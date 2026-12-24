import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { WorkflowDefinitionStorePort } from "../registry/WorkflowDefinitionStorePort.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
import { layerWith as definitionStoreLayerWith } from "../registry/WorkflowDefinitionStore.ts";
import {
  DraftStore,
  computeStructuralDiff,
  findApprovalGateRegressions,
  layerWith as draftStoreLayerWith,
} from "./DraftStore.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_ID = WorkflowDefId.make("wf-cas");
const ADMIN_A = SteeringAuthorId.make("admin-a");
const ADMIN_B = SteeringAuthorId.make("admin-b");

const makeDef = (overrides?: Partial<WorkflowDefinitionV1>): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "CAS Workflow",
  entryNodeId: WorkflowNodeId.make("n-step"),
  pinnedTemplates: { refiner: 1, builder: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-step"),
      kind: "step",
      label: "Step 1",
      templateId: "refiner",
      budget: { maxTurns: 5, maxDurationMs: 30_000, maxCostUsd: 1.0 },
    },
    {
      nodeId: WorkflowNodeId.make("n-gate"),
      kind: "approval_gate",
      label: "Owner Gate",
      approvalGate: {
        gateId: "gate-1",
        requiredRole: "owner",
        promptTitle: "Approve",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-step"),
      toNodeId: WorkflowNodeId.make("n-gate"),
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-step")]: { x: 0, y: 0 },
    [WorkflowNodeId.make("n-gate")]: { x: 200, y: 0 },
  },
  ...overrides,
});

const makeTestLayer = () => {
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1_000);
  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const drafts = Layer.provideMerge(draftStoreLayerWith({ now }), sqlLayer);
  return Layer.provideMerge(definitionStoreLayerWith({ now }), drafts);
};

describe("DraftStore & computeStructuralDiff (D-7)", () => {
  it("computes exact structural diff for nodes, edges, budgets, templates, and approval-gate regressions", () => {
    const base = makeDef();
    const candidate: WorkflowDefinitionV1 = {
      ...base,
      name: "CAS Workflow v2",
      pinnedTemplates: { refiner: 2, builder: 1, reviewer: 1 },
      nodes: [
        {
          nodeId: WorkflowNodeId.make("n-step"),
          kind: "step",
          label: "Step 1 Updated",
          templateId: "refiner",
          budget: { maxTurns: 10, maxDurationMs: 60_000, maxCostUsd: 2.5 },
        },
        {
          nodeId: WorkflowNodeId.make("n-gate"),
          kind: "approval_gate",
          label: "Weakened Gate",
          approvalGate: {
            gateId: "gate-1",
            requiredRole: "pm",
            promptTitle: "Approve",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        },
        {
          nodeId: WorkflowNodeId.make("n-extra"),
          kind: "step",
          label: "Extra",
        },
      ],
      edges: [
        {
          edgeId: "e-2",
          fromNodeId: WorkflowNodeId.make("n-gate"),
          toNodeId: WorkflowNodeId.make("n-extra"),
        },
      ],
    };

    const diff = computeStructuralDiff(base, candidate);
    const kinds = new Set(diff.map((d) => d.kind));
    assert.isTrue(kinds.has("budget_modified"));
    assert.isTrue(kinds.has("node_modified"));
    assert.isTrue(kinds.has("node_added"));
    assert.isTrue(kinds.has("edge_removed"));
    assert.isTrue(kinds.has("edge_added"));
    assert.isTrue(kinds.has("template_pin_modified"));
    assert.isTrue(kinds.has("approval_gate_weakened"));
    assert.isTrue(kinds.has("metadata_modified"));

    const regressions = findApprovalGateRegressions(diff);
    assert.strictEqual(regressions.length, 1);
    assert.strictEqual(regressions[0]!.kind, "approval_gate_weakened");
  });

  it.effect(
    "enforces BEGIN IMMEDIATE CAS on baseVersion and draftRevision with structural conflict diffs and zero overwrites",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const drafts = yield* DraftStore;
        const defs = yield* WorkflowDefinitionStorePort;

        // Publish v1 first
        const initialDraft = yield* drafts.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-init"),
          expectedBaseVersion: 0,
          definition: makeDef(),
          authorId: ADMIN_A,
        });
        assert.strictEqual(initialDraft.draftRevision, 1);
        yield* defs.publishDraft({
          projectId: PROJECT_A,
          draftId: initialDraft.draftId,
          expectedBaseVersion: 0,
          authorId: ADMIN_A,
        });

        // Two concurrent admins edit the same shared draft on baseVersion = 1
        const sharedDraftId = WorkflowDraftId.make("draft-shared");
        const rev1 = yield* drafts.saveDraftCas({
          projectId: PROJECT_A,
          draftId: sharedDraftId,
          expectedBaseVersion: 1,
          definition: makeDef({ name: "Shared Draft Rev 1" }),
          authorId: ADMIN_A,
        });
        assert.strictEqual(rev1.draftRevision, 1);

        // Admin A advances draftRevision to 2
        const rev2 = yield* drafts.saveDraftCas({
          projectId: PROJECT_A,
          draftId: sharedDraftId,
          expectedBaseVersion: 1,
          expectedDraftRevision: 1,
          definition: makeDef({
            name: "Shared Draft Rev 2",
            pinnedTemplates: { refiner: 2, builder: 1 },
          }),
          authorId: ADMIN_A,
        });
        assert.strictEqual(rev2.draftRevision, 2);

        // Admin B tries to save with stale draftRevision=1 -> conflict with structural diff, ZERO overwrite
        const staleRevErr = yield* Effect.flip(
          drafts.saveDraftCas({
            projectId: PROJECT_A,
            draftId: sharedDraftId,
            expectedBaseVersion: 1,
            expectedDraftRevision: 1,
            definition: makeDef({ name: "Admin B Stale Write" }),
            authorId: ADMIN_B,
          }),
        );
        assert.strictEqual(staleRevErr.reason, "draft_conflict");
        assert.strictEqual(staleRevErr.conflict?.expectedDraftRevision, 1);
        assert.strictEqual(staleRevErr.conflict?.currentDraftRevision, 2);
        assert.isTrue(
          staleRevErr.conflict?.diffEntries.some((d) => d.kind === "template_pin_modified") ??
            false,
        );

        // Verify persisted draft was NOT overwritten by Admin B
        const persisted = yield* drafts.getDraft(PROJECT_A, sharedDraftId);
        assert.isTrue(Option.isSome(persisted));
        if (Option.isSome(persisted)) {
          assert.strictEqual(persisted.value.draftRevision, 2);
          assert.strictEqual(persisted.value.definition.name, "Shared Draft Rev 2");
        }

        // Admin A publishes v2; Admin B's separate draft still on baseVersion=1 fails on both save & publish
        const adminBDraft = yield* drafts.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-admin-b"),
          expectedBaseVersion: 1,
          definition: makeDef({
            nodes: makeDef().nodes.map((n) =>
              n.nodeId === WorkflowNodeId.make("n-step")
                ? { ...n, budget: { maxTurns: 9, maxDurationMs: 45_000, maxCostUsd: 2.0 } }
                : n,
            ),
          }),
          authorId: ADMIN_B,
        });
        yield* defs.publishDraft({
          projectId: PROJECT_A,
          draftId: sharedDraftId,
          expectedBaseVersion: 1,
          authorId: ADMIN_A,
        });

        const staleSaveBaseErr = yield* Effect.flip(
          drafts.saveDraftCas({
            projectId: PROJECT_A,
            draftId: adminBDraft.draftId,
            expectedBaseVersion: 1,
            expectedDraftRevision: 1,
            definition: adminBDraft.definition,
            authorId: ADMIN_B,
          }),
        );
        assert.strictEqual(staleSaveBaseErr.reason, "draft_conflict");
        assert.strictEqual(staleSaveBaseErr.conflict?.expectedBaseVersion, 1);
        assert.strictEqual(staleSaveBaseErr.conflict?.currentLatestVersion, 2);
        assert.isTrue(
          staleSaveBaseErr.conflict?.diffEntries.some((d) => d.kind === "budget_modified") ?? false,
        );

        const stalePublishErr = yield* Effect.flip(
          defs.publishDraft({
            projectId: PROJECT_A,
            draftId: adminBDraft.draftId,
            expectedBaseVersion: 1,
            authorId: ADMIN_B,
          }),
        );
        assert.strictEqual(stalePublishErr.reason, "draft_conflict");
        assert.strictEqual(stalePublishErr.conflict?.currentLatestVersion, 2);

        const listed = yield* drafts.listDrafts(PROJECT_A, WF_ID);
        assert.strictEqual(listed.length, 3);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});

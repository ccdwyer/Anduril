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
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { WorkflowDefinitionStorePort } from "./WorkflowDefinitionStorePort.ts";
import { layerWith as draftStoreLayerWith } from "../drafts/DraftStore.ts";
import { runAuthoringMigrations } from "./AuthoringMigrations.ts";
import {
  canonicalDefinitionSha256,
  canonicalSerializeJson,
  canonicalSerializeYaml,
  parseCanonicalWorkflow,
} from "./CanonicalSerializer.ts";
import {
  WorkflowDefinitionStore,
  layer as definitionStoreLayer,
  layerWith as definitionStoreLayerWith,
} from "./WorkflowDefinitionStore.ts";
import { layer as draftStoreLayer } from "../drafts/DraftStore.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_RELEASE = WorkflowDefId.make("wf-release");
const ADMIN = SteeringAuthorId.make("admin-1");
const OWNER = SteeringAuthorId.make("owner-1");

const makeWorkflow = (overrides?: Partial<WorkflowDefinitionV1>): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_RELEASE,
  version: 1,
  projectId: PROJECT_A,
  name: "Release Pipeline",
  entryNodeId: WorkflowNodeId.make("n-refine"),
  pinnedTemplates: { refiner: 1, builder: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-refine"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
      budget: { maxTurns: 5, maxDurationMs: 30_000, maxCostUsd: 1.0 },
    },
    {
      nodeId: WorkflowNodeId.make("n-build"),
      kind: "step",
      label: "Build",
      templateId: "builder",
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-refine"),
      toNodeId: WorkflowNodeId.make("n-build"),
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-refine")]: { x: 0, y: 0 },
    [WorkflowNodeId.make("n-build")]: { x: 240, y: 0 },
  },
  extensions: { "x-canvas": { zoom: 1.2 } },
  ...overrides,
});

const makeTestLayer = () => {
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1_000);
  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const drafts = Layer.provideMerge(draftStoreLayerWith({ now }), sqlLayer);
  return Layer.provideMerge(definitionStoreLayerWith({ now }), drafts);
};

describe("WorkflowDefinitionStore (D-1 / D-9)", () => {
  it.effect("never rewrites the identity or version of a reviewed draft when publishing", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* WorkflowDefinitionStore;
      const draft = yield* store.saveDraftCas({
        projectId: PROJECT_A,
        draftId: WorkflowDraftId.make("reviewed"),
        expectedBaseVersion: 0,
        definition: makeWorkflow(),
        authorId: OWNER,
      });
      // Simulate a legacy version or damaged draft row before review.
      for (const definition of [
        makeWorkflow({ version: 2 }),
        makeWorkflow({ projectId: ProjectId.make("another-project") }),
        makeWorkflow({ workflowId: WorkflowDefId.make("another-workflow") }),
      ]) {
        yield* sql`UPDATE factory_workflow_drafts
          SET definition_json = ${canonicalSerializeJson(definition)}
          WHERE project_id = ${PROJECT_A} AND draft_id = ${draft.draftId}`;
        const result = yield* Effect.result(
          store.publishDraft({
            projectId: PROJECT_A,
            draftId: draft.draftId,
            expectedBaseVersion: 0,
            expectedDraftRevision: draft.draftRevision,
            expectedCanonicalSha256: canonicalDefinitionSha256(definition),
            authorId: OWNER,
          }),
        );
        assert.strictEqual(result._tag, "Failure", "Published a different digest than reviewed");
        if (definition.version === 1) {
          assert.strictEqual(
            (yield* Effect.flip(store.getDraft(PROJECT_A, draft.draftId))).reason,
            "store",
          );
          assert.strictEqual((yield* Effect.flip(store.listDrafts(PROJECT_A))).reason, "store");
        }
      }
      assert.isEmpty(yield* store.listVersions(PROJECT_A));
      assert.isEmpty(yield* store.listPointerAudit(PROJECT_A, WF_RELEASE));
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "refuses to activate inconsistent stored versions and retains the previous pointer",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* WorkflowDefinitionStore;
        const draft = yield* store.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("active"),
          expectedBaseVersion: 0,
          definition: makeWorkflow(),
          authorId: OWNER,
        });
        const active = yield* store.publishDraft({
          projectId: PROJECT_A,
          draftId: draft.draftId,
          expectedBaseVersion: 0,
          authorId: OWNER,
        });
        // Simulate damaged storage. The public writer always derives these columns together.
        for (const [version, definition] of [
          [2, makeWorkflow({ version: 2 })],
          [3, makeWorkflow({ version: 3, projectId: ProjectId.make("another-project") })],
          [4, makeWorkflow({ version: 4, workflowId: WorkflowDefId.make("another-workflow") })],
          [5, makeWorkflow({ version: 6 })],
        ] as const) {
          const digest =
            version === 2 ? active.canonicalSha256 : canonicalDefinitionSha256(definition);
          yield* sql`
          INSERT INTO factory_workflow_definitions (
            project_id, workflow_id, version, name, canonical_json, canonical_sha256,
            node_ids_json, published_by, published_at_ms
          ) VALUES (
            ${PROJECT_A}, ${WF_RELEASE}, ${version}, 'Release Pipeline', ${canonicalSerializeJson(definition)}, ${digest},
            '["n-refine","n-build"]', ${OWNER}, 1000
          )
        `;
          const result = yield* Effect.result(
            store.rollbackPointer({
              projectId: PROJECT_A,
              workflowId: WF_RELEASE,
              expectedActiveVersion: 1,
              targetVersion: version,
              reason: "Review restored version",
              authorId: OWNER,
            }),
          );
          assert.strictEqual(result._tag, "Failure", "An inconsistent stored graph became active");
          assert.strictEqual(
            (yield* Effect.flip(store.getVersion(PROJECT_A, WF_RELEASE, version))).reason,
            "store",
          );
          assert.deepStrictEqual(
            Option.getOrNull(yield* store.getPublished(PROJECT_A, WF_RELEASE)),
            active,
          );
        }
        assert.lengthOf(yield* store.listPointerAudit(PROJECT_A, WF_RELEASE), 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces immutable published versions, atomic v2 publish, rollback pointers leaving v1 intact, and lossless export",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const sql = yield* SqlClient.SqlClient;
        const port = yield* WorkflowDefinitionStorePort;
        const store = yield* WorkflowDefinitionStore;

        // Save draft & publish v1
        const d1 = yield* port.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-v1"),
          expectedBaseVersion: 0,
          definition: makeWorkflow(),
          authorId: ADMIN,
        });
        const v1 = yield* port.publishDraft({
          projectId: PROJECT_A,
          draftId: d1.draftId,
          expectedBaseVersion: 0,
          authorId: ADMIN,
        });
        assert.strictEqual(v1.definition.version, 1);
        assert.isTrue(v1.isActive);
        assert.strictEqual(v1.canonicalSha256, canonicalDefinitionSha256(v1.definition));

        // Direct SQL mutation or deletion on published v1 is forbidden
        const sqlUpdate = yield* Effect.exit(sql`
          UPDATE factory_workflow_definitions SET name = 'Tampered' WHERE version = 1
        `);
        assert.isTrue(Exit.isFailure(sqlUpdate));
        const sqlDelete = yield* Effect.exit(sql`
          DELETE FROM factory_workflow_definitions WHERE version = 1
        `);
        assert.isTrue(Exit.isFailure(sqlDelete));

        // Publish v2 with updated budget
        const v2Def = makeWorkflow({
          name: "Release Pipeline v2",
          nodes: makeWorkflow().nodes.map((n) =>
            n.nodeId === WorkflowNodeId.make("n-refine")
              ? { ...n, budget: { maxTurns: 12, maxDurationMs: 90_000, maxCostUsd: 3.5 } }
              : n,
          ),
        });
        const d2 = yield* port.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-v2"),
          expectedBaseVersion: 1,
          definition: v2Def,
          authorId: ADMIN,
        });
        const v2 = yield* port.publishDraft({
          projectId: PROJECT_A,
          draftId: d2.draftId,
          expectedBaseVersion: 1,
          authorId: ADMIN,
        });
        assert.strictEqual(v2.definition.version, 2);
        assert.isTrue(v2.isActive);

        // Active pointer points to v2 while v1 row remains untouched and readable
        const activeNow = yield* port.getPublished(PROJECT_A, WF_RELEASE);
        assert.isTrue(Option.isSome(activeNow));
        if (Option.isSome(activeNow)) {
          assert.strictEqual(activeNow.value.definition.version, 2);
        }

        const v1Immutable = yield* port.getVersion(PROJECT_A, WF_RELEASE, 1);
        assert.isTrue(Option.isSome(v1Immutable));
        if (Option.isSome(v1Immutable)) {
          assert.isFalse(v1Immutable.value.isActive);
          assert.strictEqual(v1Immutable.value.canonicalSha256, v1.canonicalSha256);
        }

        // Rollback pointer to v1; v2 row stays intact and audit log records both publish & rollback
        const reviewedRollback = {
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          expectedActiveVersion: 2,
          targetVersion: 1,
          reason: "v2 regression in canary",
          authorId: OWNER,
        };
        const rollback = yield* port.rollbackPointer(reviewedRollback);
        const stale = yield* Effect.flip(port.rollbackPointer(reviewedRollback));
        assert.strictEqual(stale.reason, "active_version_conflict");
        assert.strictEqual(rollback.previousVersion, 2);
        assert.strictEqual(rollback.active.definition.version, 1);
        assert.isTrue(rollback.active.isActive);

        const versions = yield* port.listVersions(PROJECT_A, WF_RELEASE);
        assert.strictEqual(versions.length, 2);
        assert.isTrue(versions[0]!.isActive);
        assert.isFalse(versions[1]!.isActive);
        assert.strictEqual(versions[1]!.canonicalSha256, v2.canonicalSha256);

        const summaries = yield* port.listDefinitions(PROJECT_A);
        assert.strictEqual(summaries.length, 1);
        assert.strictEqual(summaries[0]!.activeVersion, 1);
        assert.strictEqual(summaries[0]!.latestVersion, 2);

        const audit = yield* store.listPointerAudit(PROJECT_A, WF_RELEASE);
        assert.deepStrictEqual(
          audit.map((a) => [a.eventKind, a.fromVersion, a.toVersion]),
          [
            ["publish", null, 1],
            ["publish", 1, 2],
            ["rollback", 2, 1],
          ],
        );

        // Lossless canonical JSON and YAML exports
        const jsonExport = yield* port.exportCanonical({
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          version: 1,
          format: "json",
        });
        assert.strictEqual(jsonExport.content, canonicalSerializeJson(v1.definition));
        assert.strictEqual(jsonExport.canonicalSha256, v1.canonicalSha256);

        const yamlExport = yield* port.exportCanonical({
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          version: 2,
          format: "yaml",
        });
        assert.strictEqual(yamlExport.content, canonicalSerializeYaml(v2.definition));
        const roundTripped = yield* parseCanonicalWorkflow(yamlExport.content, "yaml");
        assert.strictEqual(canonicalDefinitionSha256(roundTripped), v2.canonicalSha256);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("provides default WorkflowDefinitionStore.layer", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const port = yield* WorkflowDefinitionStorePort;
      const defs = yield* port.listDefinitions(PROJECT_A);
      assert.deepStrictEqual(defs, []);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          definitionStoreLayer,
          Layer.provideMerge(draftStoreLayer, NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );
});

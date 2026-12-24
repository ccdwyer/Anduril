import { reviewStarter } from "@t3tools/shared/factoryWorkflowProposals";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  createIntakeWorkflow,
  TrustedActionId,
  type TrustedActionRef,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DRpcGateway } from "./AuthoringGateways.ts";
import { runCheckAfterBuild, withCheckAfterBuild } from "./CheckAfterBuild.ts";
import { layerWith as draftStoreLayerWith } from "./drafts/DraftStore.ts";
import {
  makeFakeAuthoringAcl,
  makeFakeDryRunSandbox,
  makeFakeWorkflowValidator,
} from "./fakes/FakeAuthoringPorts.ts";
import { runAuthoringMigrations } from "./registry/AuthoringMigrations.ts";
import { canonicalDefinitionSha256 } from "./registry/CanonicalSerializer.ts";
import { layer as publishControllerLayer } from "./registry/PublishController.ts";
import { layerWith as trustedActionRegistryLayerWith } from "./registry/TrustedActionRegistry.ts";
import { TrustedActionRegistryPort } from "./registry/TrustedActionRegistryPort.ts";
import { layerWith as definitionStoreLayerWith } from "./registry/WorkflowDefinitionStore.ts";
import { layerWith as promptTemplateStoreLayerWith } from "./templates/PromptTemplateStore.ts";
import { layer as authoringRpcLayer } from "./acl/AuthoringRpc.ts";

const PROJECT = ProjectId.make("project-shop");
const OWNER = { subject: "sub-owner", scopes: [AuthOrchestrationReadScope] };
const ADMIN = { subject: "sub-admin", scopes: [AuthOrchestrationReadScope] };
const check = (version: number, sha: string): TrustedActionRef => ({
  actionId: TrustedActionId.make("checks-verify"),
  version,
  contentSha256: sha.repeat(64) as Sha256Hex,
  displayLabel: "checks/verify",
  editable: false,
});

const testLayer = () => {
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1_000);
  const acl = makeFakeAuthoringAcl();
  acl.registerActor({
    subject: ADMIN.subject,
    actorId: SteeringAuthorId.make("admin-1"),
    rolesByProject: { [PROJECT]: ["workflow_admin"] },
  });
  acl.registerActor({
    subject: OWNER.subject,
    actorId: SteeringAuthorId.make("owner-1"),
    rolesByProject: { [PROJECT]: ["owner"] },
  });
  const stores = promptTemplateStoreLayerWith({ now }).pipe(
    Layer.provideMerge(trustedActionRegistryLayerWith({ now })),
    Layer.provideMerge(definitionStoreLayerWith({ now })),
    Layer.provideMerge(draftStoreLayerWith({ now })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  return authoringRpcLayer.pipe(
    Layer.provideMerge(publishControllerLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        acl.layer,
        makeFakeWorkflowValidator().layer,
        makeFakeDryRunSandbox({ now }).layer,
      ),
    ),
  );
};

const publish = Effect.fn(function* (definition: WorkflowDefinitionV1, session = ADMIN) {
  const rpc = yield* DRpcGateway;
  const { draft } = yield* rpc.saveDraft(
    {
      projectId: PROJECT,
      draftId: WorkflowDraftId.make("starter-" + definition.workflowId),
      expectedBaseVersion: definition.version - 1,
      expectedDraftRevision: 0,
      definition,
    },
    session,
  );
  const { report } = yield* rpc.runDryRun(
    {
      projectId: PROJECT,
      workflowId: definition.workflowId,
      draftId: draft.draftId,
      expectedDraftRevision: draft.draftRevision,
    },
    session,
  );
  yield* rpc.publishDraft(
    {
      projectId: PROJECT,
      draftId: draft.draftId,
      expectedBaseVersion: definition.version - 1,
      expectedDraftRevision: draft.draftRevision,
      expectedCanonicalSha256: canonicalDefinitionSha256(draft.definition),
      reviewedDryRunId: report.dryRunId,
    },
    session,
  );
});

it("puts the check between the build step and whatever followed it", () => {
  const starter = createIntakeWorkflow(PROJECT);
  const next = withCheckAfterBuild(starter, check(1, "a"));
  assert.isNotNull(next);
  const node = next.nodes.find((n) => n.kind === "trusted_action");
  assert.strictEqual(node?.nodeId, "check-checks-verify");
  assert.deepStrictEqual(
    next.edges.map((edge) => [edge.fromNodeId, edge.toNodeId]),
    [
      ["check-checks-verify", "review"],
      ["build", "check-checks-verify"],
    ],
  );
  assert.isNull(withCheckAfterBuild(next, check(1, "a")));
  const moved = withCheckAfterBuild(next, check(2, "b"));
  assert.strictEqual(moved?.nodes.length, next.nodes.length);
  assert.deepStrictEqual(
    moved?.nodes.find((n) => n.nodeId === "check-checks-verify"),
    {
      nodeId: WorkflowNodeId.make("check-checks-verify"),
      kind: "trusted_action",
      label: "checks/verify",
      trustedAction: check(2, "b"),
    },
  );
  assert.isNull(withCheckAfterBuild({ ...starter, nodes: starter.nodes.slice(1) }, check(1, "a")));
});

it.effect(
  "publishes a new version with the check after the build, and says why when it cannot",
  () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const rpc = yield* DRpcGateway;
      const none = yield* runCheckAfterBuild(rpc, ADMIN, PROJECT, check(1, "a"));
      assert.deepStrictEqual(none.published, []);
      assert.match(none.skipped ?? "", /no published workflow/);

      yield* publish(createIntakeWorkflow(PROJECT));
      yield* (yield* TrustedActionRegistryPort).register({
        ...check(1, "a"),
        scriptRelPath: "checks/verify",
      });
      const added = yield* runCheckAfterBuild(rpc, ADMIN, PROJECT, check(1, "a"));
      assert.deepStrictEqual(added, {
        published: ["Build and review an approved change version 2"],
      });
      const { record } = yield* rpc.getDefinition(
        { projectId: PROJECT, workflowId: createIntakeWorkflow(PROJECT).workflowId },
        ADMIN,
      );
      assert.strictEqual(record.definition.version, 2);
      assert.isTrue(record.definition.nodes.some((node) => node.kind === "trusted_action"));

      const again = yield* runCheckAfterBuild(rpc, ADMIN, PROJECT, check(1, "a"));
      assert.deepStrictEqual(again, { published: [] });

      const unregistered = yield* Effect.flip(
        runCheckAfterBuild(rpc, ADMIN, PROJECT, check(2, "b")),
      );
      assert.match(unregistered.message, /checks-verify/);
    }).pipe(Effect.provide(testLayer())),
);

it.effect("keeps earlier publications and continues past a running feature", () =>
  Effect.gen(function* () {
    yield* runAuthoringMigrations();
    const rpc = yield* DRpcGateway;
    for (const name of ["One", "Two", "Three"])
      yield* publish({
        ...createIntakeWorkflow(PROJECT),
        name,
        workflowId: WorkflowDefId.make(name.toLowerCase()),
      });
    yield* (yield* TrustedActionRegistryPort).register({
      ...check(1, "a"),
      scriptRelPath: "checks/verify",
    });
    let calls = 0;
    const result = yield* runCheckAfterBuild(
      {
        ...rpc,
        publishDraft: (input, session) =>
          ++calls === 2
            ? Effect.fail(
                new FactoryAuthoringError({
                  reason: "running_features",
                  message: "Review affected features",
                }),
              )
            : rpc.publishDraft(input, session),
      },
      ADMIN,
      PROJECT,
      check(1, "a"),
    );
    assert.lengthOf(result.published, 2);
    assert.strictEqual(calls, 3);
    assert.include(
      result.skipped ?? "",
      "has features running. Its draft with the check is open in the Designer",
    );
  }).pipe(Effect.provide(testLayer())),
);

it.effect("skips the second-review starter before opening a check draft", () =>
  Effect.gen(function* () {
    yield* runAuthoringMigrations();
    const rpc = yield* DRpcGateway;
    const definition = reviewStarter(PROJECT, 1, { model: "claude-sonnet-4-6", effort: "high" });
    yield* publish(definition, OWNER);
    const result = yield* runCheckAfterBuild(rpc, ADMIN, PROJECT, check(1, "a"));
    assert.include(result.skipped ?? "", "Turn off the second review");
    assert.lengthOf(
      (yield* rpc.listDrafts({ projectId: PROJECT, workflowId: definition.workflowId }, ADMIN))
        .drafts,
      1,
    );
  }).pipe(Effect.provide(testLayer())),
);

import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  type Sha256Hex,
  SteeringAuthorId,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeFakePromptTemplateStore,
  makeFakeTrustedActionRegistry,
} from "../../d/fakes/FakeDPorts.ts";
import { WorkflowValidatorPort } from "../../d/ports/WorkflowValidatorPort.ts";
import * as WorkflowValidator from "./WorkflowValidator.ts";

const PROJECT_A = ProjectId.make("proj-validator");
const WF_ID = WorkflowDefId.make("wf-deploy");
const SIGN_ACTION = TrustedActionId.make("sign-artifact");
const GOOD_SHA = "1".repeat(64) as Sha256Hex;
const BAD_SHA = "2".repeat(64) as Sha256Hex;
const ADMIN = SteeringAuthorId.make("admin-1");

const nodeId = (raw: string) => WorkflowNodeId.make(raw);

const makeValidWorkflow = (overrides?: Partial<WorkflowDefinitionV1>): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Deploy Workflow",
  entryNodeId: nodeId("n-step"),
  pinnedTemplates: { refiner: 1, builder: 1 },
  nodes: [
    {
      nodeId: nodeId("n-step"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
      budget: { maxTurns: 5, maxDurationMs: 30_000, maxCostUsd: 1.0 },
    },
    {
      nodeId: nodeId("n-fanout"),
      kind: "fanout",
      label: "Verify Matrix",
      fanOutBounds: {
        maxBranches: 4,
        maxConcurrency: 2,
        joinNodeId: nodeId("n-join"),
      },
    },
    {
      nodeId: nodeId("n-call-a"),
      kind: "call",
      label: "iOS Check",
      requiredPool: "interactive",
      callTarget: { workflowName: "verify-ios", version: 1 },
      timeoutMs: 60_000,
      slotHandoff: "transfer_to_child",
      childRequiresInteractiveSlot: true,
    },
    {
      nodeId: nodeId("n-call-b"),
      kind: "call",
      label: "Web Check",
      requiredPool: "headless",
      callTarget: { workflowName: "verify-web", version: 1 },
      timeoutMs: 60_000,
      slotHandoff: "none",
      childRequiresInteractiveSlot: false,
    },
    {
      nodeId: nodeId("n-join"),
      kind: "join",
      label: "Join Verifiers",
      fanOutNodeId: nodeId("n-fanout"),
      joinPolicy: "all",
    },
    {
      nodeId: nodeId("n-gate"),
      kind: "approval_gate",
      label: "Owner Approval",
      approvalGate: {
        gateId: "gate-release",
        requiredRole: "owner",
        promptTitle: "Approve deploy?",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: nodeId("n-trusted"),
      kind: "trusted_action",
      label: "Sign Release",
      trustedAction: {
        actionId: SIGN_ACTION,
        version: 1,
        contentSha256: GOOD_SHA,
        displayLabel: "Sign Release Script",
        editable: false,
      },
    },
    {
      nodeId: nodeId("n-send"),
      kind: "send_task",
      label: "Notify Release",
      taskTarget: { workflowName: "notify-release", version: 1 },
      cancellationPolicy: "independent",
      taskBudget: { maxTurns: 2, maxDurationMs: 10_000, maxCostUsd: 0.25 },
    },
  ],
  edges: [
    { edgeId: "e-1", fromNodeId: nodeId("n-step"), toNodeId: nodeId("n-fanout") },
    { edgeId: "e-2", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-call-a") },
    { edgeId: "e-3", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-call-b") },
    { edgeId: "e-4", fromNodeId: nodeId("n-call-a"), toNodeId: nodeId("n-join") },
    { edgeId: "e-5", fromNodeId: nodeId("n-call-b"), toNodeId: nodeId("n-join") },
    { edgeId: "e-6", fromNodeId: nodeId("n-join"), toNodeId: nodeId("n-gate") },
    { edgeId: "e-7", fromNodeId: nodeId("n-gate"), toNodeId: nodeId("n-trusted") },
    { edgeId: "e-8", fromNodeId: nodeId("n-trusted"), toNodeId: nodeId("n-send") },
  ],
  layout: {
    [nodeId("n-step")]: { x: 0, y: 0 },
  },
  ...overrides,
});

const makeValidatorLayer = () => {
  const registry = makeFakeTrustedActionRegistry();
  const templateStore = makeFakePromptTemplateStore();
  const layer = WorkflowValidator.layer.pipe(
    Layer.provide(Layer.mergeAll(registry.layer, templateStore.layer)),
  );
  return { registry, templateStore, layer };
};

describe("WorkflowValidator (D-5)", () => {
  it.effect("accepts a well-formed graph with all node kinds, bounds, and verified actions", () =>
    Effect.gen(function* () {
      const { registry, layer } = makeValidatorLayer();
      yield* registry.service.register({
        actionId: SIGN_ACTION,
        version: 1,
        scriptRelPath: "scripts/trusted/sign.ts",
        contentSha256: GOOD_SHA,
        displayLabel: "Sign Release Script",
      });

      const result = yield* WorkflowValidatorPort.pipe(
        Effect.flatMap((v) =>
          v.validate({
            definition: makeValidWorkflow(),
            actorPermissions: ["author_workflow", "publish_workflow"],
            baseDefinition: makeValidWorkflow(),
          }),
        ),
        Effect.provide(layer),
      );

      assert.isTrue(result.valid);
      assert.deepStrictEqual(result.issues, []);
    }),
  );

  it.effect("rejects unbounded fanout (maxBranches > 32, maxConcurrency > 16, missing join)", () =>
    Effect.gen(function* () {
      const { registry, layer } = makeValidatorLayer();
      yield* registry.service.register({
        actionId: SIGN_ACTION,
        version: 1,
        scriptRelPath: "scripts/trusted/sign.ts",
        contentSha256: GOOD_SHA,
        displayLabel: "Sign",
      });

      const excessiveBranches = makeValidWorkflow({
        nodes: makeValidWorkflow().nodes.map((node) =>
          node.kind === "fanout"
            ? {
                ...node,
                fanOutBounds: {
                  maxBranches: WorkflowValidator.MAX_FANOUT_BRANCHES + 1,
                  maxConcurrency: WorkflowValidator.MAX_FANOUT_CONCURRENCY + 1,
                  joinNodeId: nodeId("n-join"),
                },
              }
            : node,
        ),
      });

      const resExcessive = yield* WorkflowValidatorPort.pipe(
        Effect.flatMap((v) =>
          v.validate({
            definition: excessiveBranches,
            actorPermissions: ["author_workflow"],
          }),
        ),
        Effect.provide(layer),
      );
      assert.isFalse(resExcessive.valid);
      assert.isTrue(resExcessive.issues.some((i) => i.code === "unbounded_fanout"));

      // Fanout with joinNodeId pointing to non-join node + orphan join
      const badJoinTarget = makeValidWorkflow({
        nodes: makeValidWorkflow().nodes.map((node) =>
          node.kind === "fanout"
            ? {
                ...node,
                fanOutBounds: {
                  maxBranches: 4,
                  maxConcurrency: 2,
                  joinNodeId: nodeId("n-gate"),
                },
              }
            : node,
        ),
      });
      const resBadJoin = yield* WorkflowValidatorPort.pipe(
        Effect.flatMap((v) =>
          v.validate({
            definition: badJoinTarget,
            actorPermissions: ["author_workflow"],
          }),
        ),
        Effect.provide(layer),
      );
      assert.isFalse(resBadJoin.valid);
      assert.strictEqual(
        resBadJoin.issues.filter((i) => i.code === "unmatched_join").length >= 2,
        true,
      );
    }),
  );

  it.effect(
    "rejects missing entryNodeId, duplicate nodeIds, unreachable nodes, cycles, and self-recursion",
    () =>
      Effect.gen(function* () {
        const { registry, layer } = makeValidatorLayer();
        yield* registry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/sign.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign",
        });

        const base = makeValidWorkflow();
        const orphanNode: WorkflowGraphNode = {
          nodeId: nodeId("n-orphan"),
          kind: "step",
          label: "Orphan",
        };
        const dupNode: WorkflowGraphNode = {
          nodeId: nodeId("n-step"),
          kind: "step",
          label: "Duplicate Step",
        };
        const recursiveCall: WorkflowGraphNode = {
          nodeId: nodeId("n-recursive"),
          kind: "call",
          label: "Self Call",
          callTarget: { workflowName: WF_ID, version: 1 },
          timeoutMs: 5_000,
          slotHandoff: "none",
        };
        const cycleEdge: WorkflowGraphEdge = {
          edgeId: "e-cycle",
          fromNodeId: nodeId("n-send"),
          toNodeId: nodeId("n-step"),
        };
        const danglingEdge: WorkflowGraphEdge = {
          edgeId: "e-dangling",
          fromNodeId: nodeId("n-send"),
          toNodeId: nodeId("n-missing"),
        };

        const broken = makeValidWorkflow({
          nodes: [...base.nodes, orphanNode, dupNode, recursiveCall],
          edges: [
            ...base.edges,
            cycleEdge,
            danglingEdge,
            { edgeId: "e-rec", fromNodeId: nodeId("n-send"), toNodeId: nodeId("n-recursive") },
          ],
        });

        const result = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: broken,
              actorPermissions: ["author_workflow"],
            }),
          ),
          Effect.provide(layer),
        );

        assert.isFalse(result.valid);
        const codes = new Set(result.issues.map((i) => i.code));
        assert.isTrue(codes.has("duplicate_node_id"));
        assert.isTrue(codes.has("unreachable_node"));
        assert.isTrue(codes.has("cycle_detected"));
        assert.isTrue(codes.has("dangling_edge_ref"));

        // Missing entryNodeId
        const missingEntry = makeValidWorkflow({ entryNodeId: nodeId("n-does-not-exist") });
        const missingRes = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: missingEntry,
              actorPermissions: ["author_workflow"],
            }),
          ),
          Effect.provide(layer),
        );
        assert.isFalse(missingRes.valid);
        assert.isTrue(missingRes.issues.some((i) => i.code === "missing_entry_node"));
      }),
  );

  it.effect(
    "rejects unknown template refs, unverified/mismatched trusted_action refs, and inline code smuggling",
    () =>
      Effect.gen(function* () {
        const { registry, templateStore, layer } = makeValidatorLayer();
        yield* registry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/sign.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign",
        });
        // Only v1 exists in template store; v2 is missing
        yield* templateStore.service.createVersion({
          projectId: PROJECT_A,
          templateId: "refiner",
          body: "Refine v1",
          authorId: ADMIN,
        });

        const base = makeValidWorkflow();
        const tampered = makeValidWorkflow({
          pinnedTemplates: { refiner: 2, unknown_tpl: 1 },
          extensions: { nested: { scriptSource: "console.log('pwn')" } },
          nodes: base.nodes.map((node) => {
            if (node.kind === "trusted_action") {
              return {
                ...node,
                trustedAction: { ...node.trustedAction, contentSha256: BAD_SHA },
                extensions: { note: "eval('1+1')" },
              };
            }
            return node;
          }),
        });

        const res = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: tampered,
              actorPermissions: ["author_workflow"],
            }),
          ),
          Effect.provide(layer),
        );

        assert.isFalse(res.valid);
        const codes = new Set(res.issues.map((i) => i.code));
        assert.isTrue(codes.has("dangling_template_ref"));
        assert.isTrue(codes.has("trusted_action_hash_mismatch"));
        assert.isTrue(codes.has("inline_code_forbidden"));

        // Completely unregistered trusted action -> dangling_trusted_action_ref
        const unregistered = makeValidWorkflow({
          nodes: base.nodes.map((node) =>
            node.kind === "trusted_action"
              ? {
                  ...node,
                  trustedAction: {
                    ...node.trustedAction,
                    actionId: TrustedActionId.make("unknown-script"),
                  },
                }
              : node,
          ),
        });
        const unregRes = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: unregistered,
              actorPermissions: ["author_workflow"],
            }),
          ),
          Effect.provide(layer),
        );
        assert.isFalse(unregRes.valid);
        assert.isTrue(unregRes.issues.some((i) => i.code === "dangling_trusted_action_ref"));
      }),
  );

  it.effect(
    "rejects interactive slot deadlock on call without release_before_call or transfer_to_child",
    () =>
      Effect.gen(function* () {
        const { registry, layer } = makeValidatorLayer();
        yield* registry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/sign.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign",
        });

        const deadlocked = makeValidWorkflow({
          nodes: makeValidWorkflow().nodes.map((node) =>
            node.nodeId === nodeId("n-call-a") && node.kind === "call"
              ? { ...node, slotHandoff: "none" as const }
              : node,
          ),
        });
        const resDeadlocked = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: deadlocked,
              actorPermissions: ["author_workflow"],
            }),
          ),
          Effect.provide(layer),
        );
        assert.isFalse(resDeadlocked.valid);
        assert.isTrue(resDeadlocked.issues.some((i) => i.code === "interactive_slot_deadlock"));

        // release_before_call resolves the deadlock cleanly
        const released = makeValidWorkflow({
          nodes: makeValidWorkflow().nodes.map((node) =>
            node.nodeId === nodeId("n-call-a") && node.kind === "call"
              ? { ...node, slotHandoff: "release_before_call" as const }
              : node,
          ),
        });
        const resReleased = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: released,
              actorPermissions: ["author_workflow"],
            }),
          ),
          Effect.provide(layer),
        );
        assert.isTrue(resReleased.valid);
      }),
  );

  it.effect(
    "rejects approval gate removal, weakening, or structural bypass without remove_approval_gate permission",
    () =>
      Effect.gen(function* () {
        const { registry, layer } = makeValidatorLayer();
        yield* registry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/sign.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign",
        });

        const base = makeValidWorkflow();

        // 1. Weakening role from owner -> developer
        const weakened = makeValidWorkflow({
          nodes: base.nodes.map((node) =>
            node.kind === "approval_gate"
              ? {
                  ...node,
                  approvalGate: { ...node.approvalGate, requiredRole: "developer" as const },
                }
              : node,
          ),
        });
        const weakRes = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: weakened,
              actorPermissions: ["author_workflow", "publish_workflow"],
              baseDefinition: base,
            }),
          ),
          Effect.provide(layer),
        );
        assert.isFalse(weakRes.valid);
        assert.isTrue(weakRes.issues.some((i) => i.code === "approval_gate_removal_forbidden"));

        // 2. Structural bypass edge skipping n-join -> n-trusted around n-gate
        const bypassed = makeValidWorkflow({
          edges: [
            ...base.edges,
            { edgeId: "e-bypass", fromNodeId: nodeId("n-join"), toNodeId: nodeId("n-trusted") },
          ],
        });
        const bypassRes = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: bypassed,
              actorPermissions: ["author_workflow"],
              baseDefinition: base,
            }),
          ),
          Effect.provide(layer),
        );
        assert.isFalse(bypassRes.valid);
        assert.isTrue(bypassRes.issues.some((i) => i.code === "approval_gate_removal_forbidden"));

        // 3. Same weakening succeeds when actor holds remove_approval_gate
        const authorizedRes = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({
              definition: weakened,
              actorPermissions: ["author_workflow", "remove_approval_gate"],
              baseDefinition: base,
            }),
          ),
          Effect.provide(layer),
        );
        assert.isTrue(authorizedRes.valid);
      }),
  );
});

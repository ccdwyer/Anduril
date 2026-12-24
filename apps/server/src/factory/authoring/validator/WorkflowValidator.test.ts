import { reviewStarter } from "@t3tools/shared/factoryWorkflowProposals";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";

import {
  makeFakePromptTemplateStore,
  makeFakeTrustedActionRegistry,
} from "../fakes/FakeAuthoringPorts.ts";
import { WorkflowValidatorPort } from "./WorkflowValidatorPort.ts";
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

  it.effect.each(["ideation:review", "ideation-review"])(
    "reserves the ideation: prefix for ideation leases (%s)",
    (raw) =>
      Effect.gen(function* () {
        const { registry, layer } = makeValidatorLayer();
        yield* registry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/sign.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign Release Script",
        });
        const definition = JSON.parse(
          JSON.stringify(makeValidWorkflow()).replaceAll('"n-step"', JSON.stringify(raw)),
        ) as WorkflowDefinitionV1;
        const result = yield* WorkflowValidatorPort.pipe(
          Effect.flatMap((v) =>
            v.validate({ definition, actorPermissions: ["author_workflow", "publish_workflow"] }),
          ),
          Effect.provide(layer),
        );
        assert.deepStrictEqual(
          result.issues,
          raw.startsWith("ideation:")
            ? [
                {
                  severity: "error",
                  code: "invalid_node_config",
                  nodeId: nodeId(raw),
                  message: 'Step ids cannot start with "ideation:". That prefix is reserved.',
                },
              ]
            : [],
        );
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
        assert.isTrue(
          result.issues.some((i) => i.code === "cycle_detected" && i.edgeId === cycleEdge.edgeId),
        );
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

  it.effect(
    "S3-10 & S3-24: treats branch.defaultEdgeTarget as an edge in cycle/gate analyses, ranks gate_approver > workflow_admin, and validates next-version self-recursion, budget ceilings, and conditionExpr grammar",
    () =>
      Effect.gen(function* () {
        const layer = WorkflowValidator.layer;
        const validate = (
          definition: WorkflowDefinitionV1,
          options?: {
            readonly baseDefinition?: WorkflowDefinitionV1 | null;
            readonly actorPermissions?: ReadonlyArray<ProjectAccessAction>;
            readonly expectedNextVersion?: number;
          },
        ) =>
          WorkflowValidatorPort.pipe(
            Effect.flatMap((v) =>
              v.validate({
                definition,
                actorPermissions: options?.actorPermissions ?? ["author_workflow"],
                baseDefinition: options?.baseDefinition ?? null,
                ...(options?.expectedNextVersion !== undefined
                  ? { expectedNextVersion: options.expectedNextVersion }
                  : {}),
              }),
            ),
            Effect.provide(layer),
          );

        // 1. S3-10: defaultEdgeTarget forming a cycle fails with cycle_detected
        const defaultTargetCycle: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          projectId: PROJECT_A,
          version: 1,
          entryNodeId: nodeId("n-branch"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-branch"),
              kind: "branch",
              label: "Retry Branch",
              conditionExpr: "input.retry == true",
              defaultEdgeTarget: nodeId("n-branch"),
            },
            { nodeId: nodeId("n-end"), kind: "step", label: "End" },
          ],
          edges: [
            {
              edgeId: "e-1",
              fromNodeId: nodeId("n-branch"),
              toNodeId: nodeId("n-end"),
              condition: "false",
            },
          ],
          layout: {},
        };
        const cycleRes = yield* validate(defaultTargetCycle);
        assert.isFalse(cycleRes.valid);
        const defaultCycle = cycleRes.issues.find((i) => i.code === "cycle_detected");
        assert.isDefined(defaultCycle);
        assert.isUndefined(defaultCycle.edgeId);
        assert.include(defaultCycle.message, "defaultEdgeTarget");

        // 2. S3-10: defaultEdgeTarget skipping a mandatory approval_gate fails with approval_gate_removal_forbidden
        const gatedBase: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          projectId: PROJECT_A,
          version: 1,
          entryNodeId: nodeId("n-branch"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-branch"),
              kind: "branch",
              label: "Mode Branch",
              conditionExpr: "input.mode == 'fast'",
            },
            {
              nodeId: nodeId("n-gate"),
              kind: "approval_gate",
              label: "Release Gate",
              approvalGate: {
                gateId: "gate-release",
                promptTitle: "Release Gate",
                requiredRole: "gate_approver",
                removableOnlyWithPermission: "remove_approval_gate",
              },
            },
            { nodeId: nodeId("n-deploy"), kind: "step", label: "Deploy" },
          ],
          edges: [
            { edgeId: "e-1", fromNodeId: nodeId("n-branch"), toNodeId: nodeId("n-gate") },
            { edgeId: "e-2", fromNodeId: nodeId("n-gate"), toNodeId: nodeId("n-deploy") },
          ],
          layout: {},
        };
        const invalidRoutes = yield* validate({
          ...gatedBase,
          edges: [
            { ...gatedBase.edges[0]!, condition: "true" },
            { ...gatedBase.edges[0]!, edgeId: "duplicate", condition: "true" },
            { ...gatedBase.edges[0]!, edgeId: "malformed", condition: "input.ok ===" },
            { ...gatedBase.edges[1]!, condition: "false" },
          ],
        });
        assert.isFalse(invalidRoutes.valid);
        for (const id of ["duplicate", "malformed", "e-2"]) {
          assert.isTrue(
            invalidRoutes.issues.some(
              (issue) => issue.edgeId === id && issue.code === "invalid_node_config",
            ),
          );
        }
        const defaultBypassCand: WorkflowDefinitionV1 = {
          ...gatedBase,
          nodes: gatedBase.nodes.map((n) =>
            n.kind === "branch" ? { ...n, defaultEdgeTarget: nodeId("n-deploy") } : n,
          ),
        };
        const bypassRes = yield* validate(defaultBypassCand, { baseDefinition: gatedBase });
        assert.isFalse(bypassRes.valid);
        assert.isTrue(bypassRes.issues.some((i) => i.code === "approval_gate_removal_forbidden"));

        // 3. S3-10: Downgrading gate_approver -> workflow_admin is rejected (workflow_admin < gate_approver)
        const downgradedRoleCand: WorkflowDefinitionV1 = {
          ...gatedBase,
          nodes: gatedBase.nodes.map((n) =>
            n.kind === "approval_gate"
              ? {
                  ...n,
                  approvalGate: { ...n.approvalGate, requiredRole: "workflow_admin" as const },
                }
              : n,
          ),
        };
        const downgradeRes = yield* validate(downgradedRoleCand, { baseDefinition: gatedBase });
        assert.isFalse(downgradeRes.valid);
        assert.isTrue(
          downgradeRes.issues.some((i) => i.code === "approval_gate_removal_forbidden"),
        );

        // 4. S3-24: Self-recursion targeting next assigned version (definition.version + 1) fails with cycle_detected
        const nextVersionRecursion: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          projectId: PROJECT_A,
          version: 1,
          entryNodeId: nodeId("n-call"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-call"),
              kind: "call",
              label: "Self Call",
              callTarget: { workflowName: WF_ID, version: 2 },
              timeoutMs: 10_000,
              slotHandoff: "none",
            },
          ],
          edges: [],
          layout: {},
        };
        const recRes = yield* validate(nextVersionRecursion, { expectedNextVersion: 2 });
        assert.isFalse(recRes.valid);
        assert.isTrue(recRes.issues.some((i) => i.code === "cycle_detected"));

        // 5. S3-24: Excessive budget ceiling & invalid conditionExpr syntax are rejected
        const badBudgetAndExpr: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          projectId: PROJECT_A,
          version: 1,
          entryNodeId: nodeId("n-branch"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-branch"),
              kind: "branch",
              label: "Bad Branch",
              conditionExpr: "input.x ===",
              budget: { maxTurns: 999_999, maxDurationMs: 10_000, maxCostUsd: 50_000 },
            },
            { nodeId: nodeId("n-end"), kind: "step", label: "End" },
          ],
          edges: [{ edgeId: "e-1", fromNodeId: nodeId("n-branch"), toNodeId: nodeId("n-end") }],
          layout: {},
        };
        const badRes = yield* validate(badBudgetAndExpr);
        assert.isFalse(badRes.valid);
        assert.isTrue(badRes.issues.some((i) => i.code === "invalid_budget"));
        assert.isTrue(badRes.issues.some((i) => i.code === "invalid_node_config"));
      }),
  );

  it.effect(
    "R2-S3-22: rejects deep graphs (>128 nodes/depth) and deeply nested extensions with validation errors instead of stack overflow",
    () =>
      Effect.gen(function* () {
        const validator = yield* WorkflowValidatorPort;
        const deepNodes = Array.from({ length: 150 }, (_, idx) => ({
          nodeId: nodeId(`n-${idx}`),
          kind: "step" as const,
          label: `Step ${idx}`,
        }));
        const deepEdges = Array.from({ length: 149 }, (_, idx) => ({
          edgeId: `e-${idx}`,
          fromNodeId: nodeId(`n-${idx}`),
          toNodeId: nodeId(`n-${idx + 1}`),
        }));

        const deepDef: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          projectId: PROJECT_A,
          version: 1,
          entryNodeId: nodeId("n-0"),
          pinnedTemplates: {},
          nodes: deepNodes,
          edges: deepEdges,
          layout: {},
        };

        const deepRes = yield* validator.validate({
          definition: deepDef,
          actorPermissions: ["author_workflow"],
          baseDefinition: null,
        });
        assert.isFalse(deepRes.valid);
        assert.isTrue(deepRes.issues.some((i) => i.code === "invalid_node_config"));

        // Deeply nested extensions object (200 levels) must not overflow the stack
        let nested: Record<string, Schema.Json> = { leaf: "ok" };
        for (let i = 0; i < 200; i += 1) {
          nested = { child: nested };
        }
        const nestedDef: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WF_ID,
          projectId: PROJECT_A,
          version: 1,
          entryNodeId: nodeId("n-only"),
          pinnedTemplates: {},
          nodes: [{ nodeId: nodeId("n-only"), kind: "step", label: "Only" }],
          edges: [],
          layout: {},
          extensions: nested,
        };
        const nestedRes = yield* validator.validate({
          definition: nestedDef,
          actorPermissions: ["author_workflow"],
          baseDefinition: null,
        });
        assert.isFalse(nestedRes.valid);
        assert.isTrue(nestedRes.issues.some((i) => i.code === "inline_code_forbidden"));
      }).pipe(Effect.provide(WorkflowValidator.layer)),
  );
});

it.effect("reserves the isolated review node across edits, regardless of its label", () =>
  Effect.gen(function* () {
    const validator = yield* WorkflowValidatorPort;
    const starter = reviewStarter(PROJECT_A, 1, { model: "claude-sonnet-4-6", effort: "high" });
    const validate = (definition: WorkflowDefinitionV1) =>
      validator.validate({ definition, actorPermissions: ["author_workflow", "publish_workflow"] });
    assert.isTrue((yield* validate(starter)).valid);
    const edited = yield* validate({
      ...starter,
      nodes: starter.nodes.map((n, i) => (i === 1 ? { ...n, label: "Different label" } : n)),
    });
    assert.include(
      edited.issues.map((i) => i.message),
      "Turn off the second review before customizing this workflow.",
    );
    const custom = JSON.parse(
      JSON.stringify(starter).replaceAll("factory-second-review", "ordinary"),
    ) as WorkflowDefinitionV1;
    assert.isTrue((yield* validate(custom)).valid);
  }).pipe(Effect.provide(makeValidatorLayer().layer)),
);

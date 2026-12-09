import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  ProjectId,
  type Sha256Hex,
  SlotId,
  SteeringAuthorId,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeWorkflowComposition, makeFakeWorkflowStarter } from "../c2/fakes/FakeC2Ports.ts";
import { makeFakeTrustedActionRegistry } from "../d/fakes/FakeDPorts.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as ControlFlowExecutor from "./ControlFlowExecutor.ts";
import { runInterpreterMigrations } from "./InterpreterMigrations.ts";
import * as StepGovernance from "./StepGovernance.ts";

const PROJECT_A = ProjectId.make("proj-exec");
const WF_ID = WorkflowDefId.make("wf-all-8");
const SIGN_ACTION = TrustedActionId.make("sign-pkg");
const GOOD_SHA = "c".repeat(64) as Sha256Hex;
const WRONG_SHA = "d".repeat(64) as Sha256Hex;
const OWNER_ACTOR = SteeringAuthorId.make("owner:carol");
const nodeId = (raw: string) => WorkflowNodeId.make(raw);

const makeHarness = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* runInterpreterMigrations();
      yield* runFactorySteeringMigrations();
    }),
  ).pipe(Layer.provide(sqlite));

  const starter = makeFakeWorkflowStarter();
  starter.registerChildWorkflow("verify-ios", 1, ({ input }) => ({
    verdict: "pass",
    platform: "ios",
    received: input,
  }));
  starter.registerChildWorkflow("verify-web", 1, ({ input }) => ({
    verdict: "pass",
    platform: "web",
    received: input,
  }));
  const composition = makeFakeWorkflowComposition({ starter: starter.service });
  const trustedRegistry = makeFakeTrustedActionRegistry();

  const decisions = SteeringDecisions.layer.pipe(
    Layer.provide(
      FakeSteeringCoordinator.layer({
        step: { _tag: "Active", currentAttemptId: "attempt:1" as never },
      }),
    ),
    Layer.provide(migrations),
    Layer.provide(sqlite),
  );

  const governance = StepGovernance.layer.pipe(
    Layer.provideMerge(decisions),
    Layer.provideMerge(migrations),
    Layer.provideMerge(sqlite),
  );

  const layer = ControlFlowExecutor.layer.pipe(
    Layer.provideMerge(governance),
    Layer.provideMerge(composition.layer),
    Layer.provideMerge(trustedRegistry.layer),
  );

  return { layer, trustedRegistry, composition, starter };
};

const makeAll8NodeWorkflow = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "All 8 Node Kinds",
  entryNodeId: nodeId("n-step"),
  pinnedTemplates: { refiner: 1 },
  nodes: [
    {
      nodeId: nodeId("n-step"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
      budget: { maxTurns: 5, maxDurationMs: 60_000, maxCostUsd: 2.0 },
    },
    {
      nodeId: nodeId("n-branch"),
      kind: "branch",
      label: "Route Priority",
      conditionExpr: "input.severity == 'high'",
      defaultEdgeTarget: nodeId("n-send"),
    },
    {
      nodeId: nodeId("n-fanout"),
      kind: "fanout",
      label: "Parallel Verify",
      fanOutBounds: {
        maxBranches: 4,
        maxConcurrency: 2,
        joinNodeId: nodeId("n-join"),
      },
    },
    {
      nodeId: nodeId("n-call-1"),
      kind: "call",
      label: "Call iOS",
      callTarget: { workflowName: "verify-ios", version: 1 },
      timeoutMs: 30_000,
      slotHandoff: "transfer_to_child",
      childRequiresInteractiveSlot: true,
    },
    {
      nodeId: nodeId("n-call-2"),
      kind: "call",
      label: "Call Web",
      callTarget: { workflowName: "verify-web", version: 1 },
      timeoutMs: 30_000,
      slotHandoff: "none",
    },
    {
      nodeId: nodeId("n-step-3"),
      kind: "step",
      label: "Extra Check",
    },
    {
      nodeId: nodeId("n-join"),
      kind: "join",
      label: "Join Verify",
      fanOutNodeId: nodeId("n-fanout"),
      joinPolicy: "all",
    },
    {
      nodeId: nodeId("n-gate"),
      kind: "approval_gate",
      label: "Owner Gate",
      approvalGate: {
        gateId: "gate-ship",
        requiredRole: "owner",
        promptTitle: "Ship release?",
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
        displayLabel: "Sign Package",
        editable: false,
      },
    },
    {
      nodeId: nodeId("n-send"),
      kind: "send_task",
      label: "Publish Notes",
      taskTarget: { workflowName: "publish-notes", version: 1 },
      cancellationPolicy: "independent",
      taskBudget: { maxTurns: 3, maxDurationMs: 15_000, maxCostUsd: 0.5 },
    },
  ],
  edges: [
    { edgeId: "e-1", fromNodeId: nodeId("n-step"), toNodeId: nodeId("n-branch") },
    {
      edgeId: "e-2",
      fromNodeId: nodeId("n-branch"),
      toNodeId: nodeId("n-fanout"),
      condition: "true",
    },
    {
      edgeId: "e-2b",
      fromNodeId: nodeId("n-branch"),
      toNodeId: nodeId("n-send"),
      condition: "false",
    },
    { edgeId: "e-3", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-call-1") },
    { edgeId: "e-4", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-call-2") },
    { edgeId: "e-5", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-step-3") },
    { edgeId: "e-6", fromNodeId: nodeId("n-call-1"), toNodeId: nodeId("n-join") },
    { edgeId: "e-7", fromNodeId: nodeId("n-call-2"), toNodeId: nodeId("n-join") },
    { edgeId: "e-8", fromNodeId: nodeId("n-step-3"), toNodeId: nodeId("n-join") },
    { edgeId: "e-9", fromNodeId: nodeId("n-join"), toNodeId: nodeId("n-gate") },
    { edgeId: "e-10", fromNodeId: nodeId("n-gate"), toNodeId: nodeId("n-trusted") },
    { edgeId: "e-11", fromNodeId: nodeId("n-trusted"), toNodeId: nodeId("n-send") },
  ],
  layout: {},
});

describe("ControlFlowExecutor (D-5)", () => {
  it.effect(
    "executes all 8 node kinds with bounded fanout concurrency, C2 call/send_task, B1 approval gate pause/resume, and verified trusted_action",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* harness.trustedRegistry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/signPkg.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign Package",
        });

        const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
        const decisions = yield* SteeringDecisions.SteeringDecisions;
        const sql = yield* SqlClient.SqlClient;

        const runId = FactoryRunId.make("run-all-8");
        const binding = {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "git-sha-1",
          build: "build-1",
        };
        const def = makeAll8NodeWorkflow();

        // Phase 1: executes step -> branch(true) -> fanout(3 branches, maxConcurrency=2) -> join -> pauses at approval_gate!
        const firstPass = yield* executor.executeGraph({
          runId,
          definition: def,
          input: { severity: "high", release: "2.0.0" },
          activeSlotId: SlotId.make("slot-ios-1"),
          requestId: FactoryRequestId.make("req-all-8"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: binding,
        });

        assert.strictEqual(firstPass.status, "waiting_approval");
        assert.strictEqual(firstPass.currentNodeId, nodeId("n-gate"));
        assert.isNotNull(firstPass.pendingDecisionId);
        assert.isTrue(firstPass.peakFanOutConcurrency <= 2);
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-step")));
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-branch")));
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-fanout")));
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-call-1")));
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-call-2")));
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-step-3")));
        assert.isTrue(firstPass.completedNodeIds.includes(nodeId("n-join")));
        assert.isFalse(firstPass.completedNodeIds.includes(nodeId("n-trusted")));

        // Verify fanout/join record persisted in SQLite
        const fanoutRows = yield* sql<{
          readonly status: string;
          readonly max_concurrency: number;
        }>`
          SELECT status, max_concurrency FROM factory_interpreter_fanout_joins WHERE run_id = ${runId}
        `;
        assert.strictEqual(fanoutRows.length, 1);
        assert.strictEqual(fanoutRows[0]?.status, "completed");
        assert.strictEqual(fanoutRows[0]?.max_concurrency, 2);

        // Approve B1 decision card
        yield* decisions.decide({
          commandId: CommandId.make("cmd-ship-ok"),
          decisionId: firstPass.pendingDecisionId!,
          actor: OWNER_ACTOR,
          action: "approve",
          seenBinding: binding,
          rationale: "Verified on iOS & Web.",
          alternativesConsidered: [],
        });

        // Phase 2: resumes at approval_gate -> executes verified trusted_action -> send_task -> completes!
        const secondPass = yield* executor.executeGraph({
          runId,
          definition: def,
          input: { severity: "high", release: "2.0.0" },
          startNodeId: firstPass.currentNodeId!,
          initialCompletedNodeIds: firstPass.completedNodeIds,
          initialOutputs: firstPass.outputs,
          requestId: FactoryRequestId.make("req-all-8"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: binding,
        });

        assert.strictEqual(secondPass.status, "completed");
        assert.isNull(secondPass.currentNodeId);
        assert.isTrue(secondPass.completedNodeIds.includes(nodeId("n-gate")));
        assert.isTrue(secondPass.completedNodeIds.includes(nodeId("n-trusted")));
        assert.isTrue(secondPass.completedNodeIds.includes(nodeId("n-send")));

        // Verify C2 WorkflowCompositionPort recorded both calls and detached send_task
        const tree = yield* harness.composition.service.getCompositionTree(runId);
        assert.strictEqual(tree.filter((n) => n.edgeKind === "call").length, 2);
        assert.strictEqual(tree.filter((n) => n.edgeKind === "send_task").length, 1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "re-verifies trusted_action SHA-256 before execution and refuses tampered hashes without invoking handler",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* harness.trustedRegistry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/signPkg.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign Package",
        });

        const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
        let handlerInvoked = false;

        const tamperedDef: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WorkflowDefId.make("wf-tampered"),
          version: 1,
          projectId: PROJECT_A,
          entryNodeId: nodeId("n-trusted"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-trusted"),
              kind: "trusted_action",
              label: "Tampered Sign",
              trustedAction: {
                actionId: SIGN_ACTION,
                version: 1,
                contentSha256: WRONG_SHA,
                displayLabel: "Sign Package",
                editable: false,
              },
            },
          ],
          edges: [],
          layout: {},
        };

        const err = yield* Effect.flip(
          executor.executeGraph({
            runId: FactoryRunId.make("run-tampered"),
            definition: tamperedDef,
            input: {},
            trustedActionHandler: () =>
              Effect.sync(() => {
                handlerInvoked = true;
                return { output: { ok: true } };
              }),
          }),
        );

        assert.strictEqual(err.reason, "trusted_action_mismatch");
        assert.isFalse(handlerInvoked);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("stops cleanly with budget_exceeded and evaluates pure branch expressions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      assert.strictEqual(
        ControlFlowExecutor.evaluateBranchExpression("input.score >= 80 && input.ok == true", {
          input: { score: 90, ok: true },
          outputs: {},
        }),
        true,
      );
      assert.strictEqual(
        ControlFlowExecutor.evaluateBranchExpression(
          "input.score >= 80 || input.override == true",
          {
            input: { score: 50, override: false },
            outputs: {},
          },
        ),
        false,
      );

      const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
      const budgetDef: WorkflowDefinitionV1 = {
        schemaVersion: 1,
        workflowId: WorkflowDefId.make("wf-budget"),
        version: 1,
        projectId: PROJECT_A,
        entryNodeId: nodeId("n-heavy"),
        pinnedTemplates: {},
        nodes: [
          {
            nodeId: nodeId("n-heavy"),
            kind: "step",
            label: "Heavy Step",
            budget: { maxTurns: 2, maxDurationMs: 1_000, maxCostUsd: 0.1 },
          },
          {
            nodeId: nodeId("n-after"),
            kind: "step",
            label: "Never Reached",
          },
        ],
        edges: [{ edgeId: "e-1", fromNodeId: nodeId("n-heavy"), toNodeId: nodeId("n-after") }],
        layout: {},
      };

      const res = yield* executor.executeGraph({
        runId: FactoryRunId.make("run-budget-stop"),
        definition: budgetDef,
        input: {},
        stepHandler: () =>
          Effect.succeed({
            output: { partial: true },
            turnsUsed: 4,
            durationMs: 250,
            costUsd: 0.05,
          }),
      });

      assert.strictEqual(res.status, "budget_exceeded");
      assert.strictEqual(res.currentNodeId, nodeId("n-heavy"));
      assert.strictEqual(res.budgetExceededEvent?.type, "step_budget_exceeded");
      assert.strictEqual(res.budgetExceededEvent?.exceededMetric, "max_turns");
      assert.isFalse(res.completedNodeIds.includes(nodeId("n-after")));
    }).pipe(Effect.provide(harness.layer));
  });
});

import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SlotId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeFakeWorkflowComposition,
  makeFakeWorkflowStarter,
} from "../intake/fakes/FakeIntakePorts.ts";
import { makeFakeTrustedActionRegistry } from "../authoring/fakes/FakeAuthoringPorts.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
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

        const testStepHandler: ControlFlowExecutor.StepHandler = ({
          node,
          pinnedTemplateVersion,
          input,
        }) =>
          Effect.succeed({
            output: {
              nodeId: node.nodeId,
              kind: "step",
              label: node.label,
              templateId: node.templateId ?? null,
              pinnedTemplateVersion,
              echoedInput: input,
            },
            turnsUsed: 1,
            durationMs: 10,
            costUsd: 0.01,
          });
        const testTrustedActionHandler: ControlFlowExecutor.TrustedActionHandler = ({
          node,
          descriptor,
        }) =>
          Effect.succeed({
            output: {
              nodeId: node.nodeId,
              kind: "trusted_action",
              actionId: descriptor.actionId,
              version: descriptor.version,
              verified: true,
            },
            turnsUsed: 1,
            durationMs: 5,
            costUsd: 0,
          });

        // Phase 1: executes step -> branch(true) -> fanout(3 branches, maxConcurrency=2) -> join -> pauses at approval_gate!
        const firstPass = yield* executor.executeGraph({
          runId,
          definition: def,
          input: { severity: "high", release: "2.0.0" },
          activeSlotId: SlotId.make("slot-ios-1"),
          requestId: FactoryRequestId.make("req-all-8"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: binding,
          stepHandler: testStepHandler,
          trustedActionHandler: testTrustedActionHandler,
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
          stepHandler: testStepHandler,
          trustedActionHandler: testTrustedActionHandler,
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

  it.effect("fails the run when a trusted action reports a failure a retry would replay", () => {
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
      const result = yield* executor.executeGraph({
        runId: FactoryRunId.make("run-trusted-failed"),
        definition: {
          schemaVersion: 1,
          workflowId: WorkflowDefId.make("wf-trusted-failed"),
          version: 1,
          projectId: PROJECT_A,
          entryNodeId: nodeId("n-trusted"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-trusted"),
              kind: "trusted_action",
              label: "Remote check",
              trustedAction: {
                actionId: SIGN_ACTION,
                version: 1,
                contentSha256: GOOD_SHA,
                displayLabel: "Sign Package",
                editable: false,
              },
            },
          ],
          edges: [],
          layout: {},
        },
        input: {},
        trustedActionHandler: () =>
          Effect.fail(
            new ControlFlowExecutor.StepFailed({
              reason: "store",
              message: "Remote check job did not run. Start a new run.",
            }),
          ),
      });
      assert.strictEqual(result.status, "failed");
      assert.strictEqual(result.failureReason, "Remote check job did not run. Start a new run.");
    }).pipe(Effect.provide(harness.layer));
  });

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

  it.effect(
    "rejects an orphan join, forged saved route and duplicate branch before dispatch",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
        const source = makeAll8NodeWorkflow();
        const fork = nodeId("n-fanout"),
          route = nodeId("n-branch");
        const calls: string[] = [];
        for (const startNodeId of [nodeId("n-join"), route, fork]) {
          const error = yield* Effect.flip(
            executor.executeGraph({
              runId: FactoryRunId.make("invalid-" + startNodeId),
              startNodeId,
              definition: {
                ...source,
                edges: [
                  ...source.edges,
                  { edgeId: "duplicate", fromNodeId: fork, toNodeId: nodeId("n-step-3") },
                ],
              },
              input: {},
              initialCompletedNodeIds: [route],
              initialOutputs: { [route]: { selectedTarget: "n-step-3" } },
              stepHandler: ({ node }) =>
                Effect.sync(() => {
                  calls.push(node.nodeId);
                  return { output: null };
                }),
            }),
          );
          assert.strictEqual(error.reason, "validation_failed");
          assert.include(error.message, startNodeId);
        }
        assert.deepStrictEqual(calls, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("does not complete a join when a conditional branch takes an early exit", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
      const fork = nodeId("n-fanout"),
        route = nodeId("n-branch"),
        exit = nodeId("n-step-3"),
        join = nodeId("n-join"),
        ship = nodeId("n-step");
      const source = makeAll8NodeWorkflow();
      const definition: WorkflowDefinitionV1 = {
        ...source,
        entryNodeId: fork,
        nodes: source.nodes
          .filter((n) => [fork, route, exit, join, ship].includes(n.nodeId))
          .map((n) => (n.kind === "branch" ? { ...n, defaultEdgeTarget: exit } : n)),
        edges: [
          { edgeId: "split", fromNodeId: fork, toNodeId: route },
          { edgeId: "complete", fromNodeId: route, toNodeId: join, condition: "true" },
          { edgeId: "abandon", fromNodeId: route, toNodeId: exit, condition: "false" },
          { edgeId: "ship", fromNodeId: join, toNodeId: ship },
        ],
      };
      const result = yield* executor.executeGraph({
        runId: FactoryRunId.make("run-short-branch"),
        definition,
        input: { severity: "low" },
        stepHandler: () => Effect.succeed({ output: null }),
      });
      assert.strictEqual(result.status, "failed");
      assert.include(result.failureReason ?? "", "n-join");
      assert.isFalse(result.completedNodeIds.includes(join));
      assert.isFalse(result.completedNodeIds.includes(ship));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "an approval binding given to the executor cannot release a gate for an older build",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
        const decisions = yield* SteeringDecisions.SteeringDecisions;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const source = makeAll8NodeWorkflow();
        const gate = nodeId("n-gate");
        const definition: WorkflowDefinitionV1 = {
          ...source,
          entryNodeId: gate,
          nodes: source.nodes.filter((n) => n.nodeId === gate),
          edges: [],
        };
        const runId = FactoryRunId.make("run-old-build");
        const requestId = FactoryRequestId.make("req-old-build");
        const old = {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "head-1",
          build: "build-1",
        };
        const run = (resume: boolean, opened?: { completed: ReadonlyArray<WorkflowNodeId> }) =>
          executor.executeGraph({
            runId,
            definition,
            input: {},
            requestId,
            approvalOwner: OWNER_ACTOR,
            approvalBinding: old,
            ...(resume
              ? { startNodeId: gate, initialCompletedNodeIds: opened?.completed ?? [] }
              : {}),
          });
        const first = yield* run(false);
        assert.strictEqual(first.status, "waiting_approval");
        yield* decisions.decide({
          commandId: CommandId.make("cmd-old-build"),
          decisionId: first.pendingDecisionId!,
          actor: OWNER_ACTOR,
          action: "approve",
          seenBinding: old,
          rationale: "Looked at build-1.",
          alternativesConsidered: [],
        });
        const { correlationId } = yield* ledger.createCorrelation({
          pmThreadId: null,
          projectId: PROJECT_A,
          requestId,
          interpretedRunId: runId,
          status: "running",
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
          correlationId,
          projectId: PROJECT_A,
          requestId,
          runId,
          stepId: "build",
          attemptId: "attempt-2",
          workerId: "worker",
          leaseId: "lease",
          leaseFence: 1,
          baseSha: "base",
          headSha: "head-2",
          branchName: "factory/review",
          workspacePath: "/workspace",
          buildId: "build-2",
          buildDigest: "digest-2",
          changedPaths: ["index.html"],
        });
        const resumed = yield* run(true, { completed: first.completedNodeIds });
        assert.notStrictEqual(resumed.status, "completed");
        assert.isFalse(resumed.completedNodeIds.includes(gate));
      }).pipe(
        Effect.provide(
          ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provideMerge(harness.layer),
          ),
        ),
      );
    },
  );

  it.effect("a waiting sibling cannot mask a budget stop or authorize a later retry", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
      const source = makeAll8NodeWorkflow();
      const fork = nodeId("n-fanout"),
        gate = nodeId("n-gate"),
        step = nodeId("n-step"),
        join = nodeId("n-join");
      const definition: WorkflowDefinitionV1 = {
        ...source,
        entryNodeId: fork,
        nodes: source.nodes.filter((n) => [fork, gate, step, join].includes(n.nodeId)),
        edges: [gate, step].flatMap((id) => [
          { edgeId: "to-" + id, fromNodeId: fork, toNodeId: id },
          { edgeId: "from-" + id, fromNodeId: id, toNodeId: join },
        ]),
      };
      const result = yield* executor.executeGraph({
        runId: FactoryRunId.make("run-mixed-stop"),
        definition,
        input: {},
        requestId: FactoryRequestId.make("req-mixed-stop"),
        approvalOwner: OWNER_ACTOR,
        approvalBinding: {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "head",
          build: "build",
        },
        stepHandler: () => Effect.succeed({ output: null, turnsUsed: 6 }),
      });
      assert.strictEqual(result.status, "budget_exceeded");
      assert.strictEqual(result.currentNodeId, step);
      assert.strictEqual(result.pendingDecisionId, null);
      assert.strictEqual(result.budgetExceededEvent?.exceededMetric, "max_turns");
      assert.isFalse(result.completedNodeIds.includes(join));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([false, true])(
    "a paused check stops before the approval beside it, and only a failure ends the run (sibling fails: %s)",
    (siblingFails) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
        yield* harness.trustedRegistry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/signPkg.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign Package",
        });
        const [fan, check, gate, step, join] = ["fan", "check", "gate", "step", "join"].map(nodeId);
        const definition: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WorkflowDefId.make("wf-paused-check"),
          version: 1,
          projectId: PROJECT_A,
          name: "Paused check",
          entryNodeId: fan!,
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: fan!,
              kind: "fanout",
              label: "Fan",
              fanOutBounds: { maxBranches: 3, maxConcurrency: 1, joinNodeId: join! },
            },
            {
              nodeId: check!,
              kind: "trusted_action",
              label: "Check",
              trustedAction: {
                actionId: SIGN_ACTION,
                version: 1,
                contentSha256: GOOD_SHA,
                displayLabel: "Sign Package",
                editable: false,
              },
            },
            {
              nodeId: gate!,
              kind: "approval_gate",
              label: "Gate",
              approvalGate: {
                gateId: "ship",
                requiredRole: "owner",
                promptTitle: "Ship?",
                removableOnlyWithPermission: "remove_approval_gate",
              },
            },
            { nodeId: step!, kind: "step", label: "Step" },
            {
              nodeId: join!,
              kind: "join",
              label: "Join",
              fanOutNodeId: fan!,
              joinPolicy: "all",
            },
          ],
          edges: [check!, gate!, step!].flatMap((branch) => [
            { edgeId: `in-${branch}`, fromNodeId: fan!, toNodeId: branch },
            { edgeId: `out-${branch}`, fromNodeId: branch, toNodeId: join! },
          ]),
          layout: {},
        };
        let pausedByCheck = true;
        const run = {
          runId: FactoryRunId.make("run-paused-check"),
          definition,
          input: {},
          requestId: FactoryRequestId.make("req-paused-check"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: {
            intentRevision: FactoryIntentRevision.make(0),
            headRevision: "sha",
            build: "build",
          },
          stepHandler: () =>
            siblingFails
              ? Effect.fail(
                  new ControlFlowExecutor.StepFailed({ reason: "store", message: "Step failed." }),
                )
              : Effect.succeed({ output: "done" }),
          trustedActionHandler: () =>
            pausedByCheck
              ? Effect.fail(
                  new ControlFlowExecutor.StepPaused({ reason: "store", message: "Check waits." }),
                )
              : Effect.succeed({ output: "passed" }),
        };
        const first = yield* executor.executeGraph(run);
        // The gate opened after the check paused, so the pause did not stop the other branches.
        const steps = first.traces.map((entry) => `${entry.nodeId}:${entry.status}`);
        assert.includeMembers(steps, ["check:paused", "gate:waiting_approval"]);
        if (siblingFails) {
          assert.strictEqual(first.status, "failed");
          return;
        }
        assert.strictEqual(first.status, "running");
        assert.strictEqual(first.currentNodeId, check);
        assert.isNull(first.pendingDecisionId);
        assert.isNull(first.failureReason);
        assert.notInclude(first.completedNodeIds, check);

        pausedByCheck = false;
        const second = yield* executor.executeGraph({
          ...run,
          startNodeId: first.activeFanOutNodeId!,
          initialCompletedNodeIds: first.completedNodeIds,
          initialOutputs: first.outputs,
          initialFanOutCursors: first.fanOutCursors,
        });
        assert.strictEqual(second.status, "waiting_approval");
        assert.strictEqual(second.currentNodeId, gate);
        assert.include(second.completedNodeIds, check);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "S3-11: fan-out with approval_gate in both branches pauses without failFast and completes both branches & downstream step on resume",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
        const decisions = yield* SteeringDecisions.SteeringDecisions;

        const runId = FactoryRunId.make("run-fanout-dual-gates");
        const binding = {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "git-sha-fanout",
          build: "build-fanout",
        };
        const dualGateDef: WorkflowDefinitionV1 = {
          schemaVersion: 1,
          workflowId: WorkflowDefId.make("wf-fanout-dual-gates"),
          version: 1,
          projectId: PROJECT_A,
          name: "Dual Gate Fanout",
          entryNodeId: nodeId("n-fanout"),
          pinnedTemplates: {},
          nodes: [
            {
              nodeId: nodeId("n-fanout"),
              kind: "fanout",
              label: "Fanout",
              fanOutBounds: {
                maxBranches: 2,
                maxConcurrency: 2,
                joinNodeId: nodeId("n-join"),
              },
            },
            {
              nodeId: nodeId("n-b1-step"),
              kind: "step",
              label: "Branch 1 Step",
            },
            {
              nodeId: nodeId("n-b1-gate"),
              kind: "approval_gate",
              label: "Branch 1 Gate",
              approvalGate: {
                gateId: "gate-b1",
                requiredRole: "owner",
                promptTitle: "Approve branch 1?",
                removableOnlyWithPermission: "remove_approval_gate",
              },
            },
            {
              nodeId: nodeId("n-b2-step"),
              kind: "step",
              label: "Branch 2 Step",
            },
            {
              nodeId: nodeId("n-b2-gate"),
              kind: "approval_gate",
              label: "Branch 2 Gate",
              approvalGate: {
                gateId: "gate-b2",
                requiredRole: "owner",
                promptTitle: "Approve branch 2?",
                removableOnlyWithPermission: "remove_approval_gate",
              },
            },
            {
              nodeId: nodeId("n-join"),
              kind: "join",
              label: "Join",
              fanOutNodeId: nodeId("n-fanout"),
              joinPolicy: "all",
            },
            {
              nodeId: nodeId("n-final"),
              kind: "step",
              label: "Final Ship",
            },
          ],
          edges: [
            { edgeId: "e-f1", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-b1-step") },
            { edgeId: "e-f2", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-b2-step") },
            { edgeId: "e-b1g", fromNodeId: nodeId("n-b1-step"), toNodeId: nodeId("n-b1-gate") },
            { edgeId: "e-b1j", fromNodeId: nodeId("n-b1-gate"), toNodeId: nodeId("n-join") },
            { edgeId: "e-b2g", fromNodeId: nodeId("n-b2-step"), toNodeId: nodeId("n-b2-gate") },
            { edgeId: "e-b2j", fromNodeId: nodeId("n-b2-gate"), toNodeId: nodeId("n-join") },
            { edgeId: "e-jf", fromNodeId: nodeId("n-join"), toNodeId: nodeId("n-final") },
          ],
          layout: {},
        };

        const executedSteps: Array<string> = [];
        const stepHandler = ({ node }: { readonly node: { readonly nodeId: WorkflowNodeId } }) =>
          Effect.sync(() => {
            executedSteps.push(node.nodeId);
            return { output: { done: node.nodeId } };
          });

        // Pass 1: both branch steps run and pause at their respective approval gates
        const pass1 = yield* executor.executeGraph({
          runId,
          definition: dualGateDef,
          input: {},
          requestId: FactoryRequestId.make("req-fanout-dual"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: binding,
          stepHandler,
        });
        assert.strictEqual(pass1.status, "waiting_approval");
        assert.strictEqual(pass1.activeFanOutNodeId, nodeId("n-fanout"));
        assert.isTrue(pass1.completedNodeIds.includes(nodeId("n-b1-step")));
        assert.isTrue(pass1.completedNodeIds.includes(nodeId("n-b2-step")));
        assert.isFalse(pass1.completedNodeIds.includes(nodeId("n-join")));
        assert.isFalse(pass1.completedNodeIds.includes(nodeId("n-final")));

        // Approve ONLY branch 1's gate
        const gate1Id = StepGovernance.approvalGateDecisionId(
          runId,
          nodeId("n-b1-gate"),
          "gate-b1",
        );
        yield* decisions.decide({
          commandId: CommandId.make("cmd-b1-ok"),
          decisionId: gate1Id,
          actor: OWNER_ACTOR,
          action: "approve",
          seenBinding: binding,
          rationale: "Branch 1 approved",
          alternativesConsidered: [],
        });

        // Pass 2: resuming MUST NOT complete the join or drop branch 2; it must still wait on branch 2's gate
        const pass2 = yield* executor.executeGraph({
          runId,
          definition: dualGateDef,
          input: {},
          startNodeId: pass1.activeFanOutNodeId!,
          initialCompletedNodeIds: pass1.completedNodeIds,
          initialOutputs: pass1.outputs,
          initialFanOutCursors: pass1.fanOutCursors,
          requestId: FactoryRequestId.make("req-fanout-dual"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: binding,
          stepHandler,
        });
        assert.strictEqual(pass2.status, "waiting_approval");
        assert.strictEqual(pass2.currentNodeId, nodeId("n-b2-gate"));
        assert.isTrue(pass2.completedNodeIds.includes(nodeId("n-b1-gate")));
        assert.isFalse(pass2.completedNodeIds.includes(nodeId("n-b2-gate")));
        assert.isFalse(pass2.completedNodeIds.includes(nodeId("n-join")));
        assert.isFalse(pass2.completedNodeIds.includes(nodeId("n-final")));

        // Approve branch 2's gate
        const gate2Id = StepGovernance.approvalGateDecisionId(
          runId,
          nodeId("n-b2-gate"),
          "gate-b2",
        );
        yield* decisions.decide({
          commandId: CommandId.make("cmd-b2-ok"),
          decisionId: gate2Id,
          actor: OWNER_ACTOR,
          action: "approve",
          seenBinding: binding,
          rationale: "Branch 2 approved",
          alternativesConsidered: [],
        });

        // Pass 3: both branches approved -> join completes and n-final runs!
        const pass3 = yield* executor.executeGraph({
          runId,
          definition: dualGateDef,
          input: {},
          startNodeId: pass2.activeFanOutNodeId!,
          initialCompletedNodeIds: pass2.completedNodeIds,
          initialOutputs: pass2.outputs,
          initialFanOutCursors: pass2.fanOutCursors,
          requestId: FactoryRequestId.make("req-fanout-dual"),
          approvalOwner: OWNER_ACTOR,
          approvalBinding: binding,
          stepHandler,
        });
        assert.strictEqual(pass3.status, "completed");
        assert.isTrue(pass3.completedNodeIds.includes(nodeId("n-b1-gate")));
        assert.isTrue(pass3.completedNodeIds.includes(nodeId("n-b2-gate")));
        assert.isTrue(pass3.completedNodeIds.includes(nodeId("n-join")));
        assert.isTrue(pass3.completedNodeIds.includes(nodeId("n-final")));
        // Branch steps were NOT re-executed on resume
        assert.strictEqual(executedSteps.filter((id) => id === "n-b1-step").length, 1);
        assert.strictEqual(executedSteps.filter((id) => id === "n-b2-step").length, 1);
        assert.strictEqual(executedSteps.filter((id) => id === "n-final").length, 1);
      }).pipe(Effect.provide(harness.layer));
    },
  );
});

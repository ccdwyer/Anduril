import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  ThreadId,
  type WorkflowApprovalGateNode,
  type WorkflowStepNode,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakeProjectRoleStore } from "../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import { runInterpreterMigrations } from "./InterpreterMigrations.ts";
import * as StepGovernance from "./StepGovernance.ts";

const PROJECT_A = ProjectId.make("proj-gov");
const RUN_1 = FactoryRunId.make("run-gov-1");
const NODE_STEP = WorkflowNodeId.make("n-build");
const NODE_GATE = WorkflowNodeId.make("n-gate");
const OWNER_ACTOR = SteeringAuthorId.make("owner:alice");
const REQUEST_1 = FactoryRequestId.make("req-gov-1");

const makeGovTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* runInterpreterMigrations();
      yield* runFactorySteeringMigrations();
    }),
  ).pipe(Layer.provide(sqlite));

  const decisions = SteeringDecisions.layer.pipe(
    Layer.provide(
      FakeSteeringCoordinator.layer({
        step: { _tag: "Active", currentAttemptId: "attempt:1" as never },
      }),
    ),
    Layer.provide(migrations),
    Layer.provide(sqlite),
  );

  return StepGovernance.layer.pipe(
    Layer.provideMerge(decisions),
    Layer.provideMerge(migrations),
    Layer.provideMerge(sqlite),
  );
};

describe("StepGovernance (D-6)", () => {
  it.effect("enforces required worker capabilities and slot pool before scheduling", () =>
    Effect.gen(function* () {
      const gov = yield* StepGovernance.StepGovernance;
      const iosStep: WorkflowStepNode = {
        nodeId: NODE_STEP,
        kind: "step",
        label: "iOS Build",
        requiredCapabilities: ["os.macos", "ios.simulator", "xcode.build"],
        requiredPool: "interactive",
      };

      const linuxMiss = yield* gov.checkCapabilities(iosStep, {
        capabilities: ["os.linux", "node.build"],
        pool: "headless",
      });
      assert.isFalse(linuxMiss.eligible);
      if (!linuxMiss.eligible) {
        assert.deepStrictEqual(linuxMiss.missingCapabilities, [
          "os.macos",
          "ios.simulator",
          "xcode.build",
        ]);
        assert.strictEqual(linuxMiss.requiredPool, "interactive");
        assert.strictEqual(linuxMiss.actualPool, "headless");
      }

      const macMatch = yield* gov.checkCapabilities(iosStep, {
        capabilities: ["os.macos", "ios.simulator", "xcode.build", "capture.window"],
        pool: "interactive",
      });
      assert.isTrue(macMatch.eligible);
    }).pipe(Effect.provide(makeGovTestLayer())),
  );

  it.effect(
    "enforces StepBudgetSpec (turns, duration, cost) and persists step_budget_exceeded trace",
    () =>
      Effect.gen(function* () {
        const gov = yield* StepGovernance.StepGovernance;
        const budget = { maxTurns: 3, maxDurationMs: 10_000, maxCostUsd: 0.5 };

        const first = yield* gov.recordAndCheckBudget({
          runId: RUN_1,
          nodeId: NODE_STEP,
          budget,
          turnsDelta: 2,
          durationMsDelta: 4_000,
          costUsdDelta: 0.2,
          nowMs: 1_000,
        });
        assert.strictEqual(first.status, "within_budget");
        assert.strictEqual(first.usage.turnsUsed, 2);

        // Next increment exceeds maxCostUsd (0.2 + 0.45 = 0.65 > 0.5)
        const exceeded = yield* gov.recordAndCheckBudget({
          runId: RUN_1,
          nodeId: NODE_STEP,
          budget,
          turnsDelta: 1,
          durationMsDelta: 2_000,
          costUsdDelta: 0.45,
          nowMs: 2_000,
        });
        assert.strictEqual(exceeded.status, "budget_exceeded");
        if (exceeded.status === "budget_exceeded") {
          assert.strictEqual(exceeded.event.type, "step_budget_exceeded");
          assert.strictEqual(exceeded.event.exceededMetric, "max_cost_usd");
          assert.strictEqual(exceeded.event.limit, 0.5);
          assert.strictEqual(exceeded.event.observed, 0.65);
          assert.include(exceeded.event.trace, "step_budget_exceeded");
          assert.include(exceeded.event.trace, "max_cost_usd");
        }

        const snapOpt = yield* gov.getStepBudget(RUN_1, NODE_STEP);
        assert.isTrue(Option.isSome(snapOpt));
        if (Option.isSome(snapOpt)) {
          assert.strictEqual(snapOpt.value.exceededReason, "max_cost_usd");
          assert.strictEqual(snapOpt.value.exceededEvent?.type, "step_budget_exceeded");
        }

        const events = yield* gov.listBudgetExceededEvents(RUN_1);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0]?.exceededMetric, "max_cost_usd");

        // Also verify max_turns and max_duration_ms breaches cleanly
        const turnsNode = WorkflowNodeId.make("n-turns");
        const turnsExceeded = yield* gov.recordAndCheckBudget({
          runId: RUN_1,
          nodeId: turnsNode,
          budget: { maxTurns: 1, maxDurationMs: 60_000, maxCostUsd: 10 },
          turnsDelta: 2,
          durationMsDelta: 100,
          costUsdDelta: 0.01,
          nowMs: 3_000,
        });
        assert.strictEqual(turnsExceeded.status, "budget_exceeded");
        if (turnsExceeded.status === "budget_exceeded") {
          assert.strictEqual(turnsExceeded.event.exceededMetric, "max_turns");
        }

        const durNode = WorkflowNodeId.make("n-dur");
        const durExceeded = yield* gov.recordAndCheckBudget({
          runId: RUN_1,
          nodeId: durNode,
          budget: { maxTurns: 5, maxDurationMs: 500, maxCostUsd: 10 },
          turnsDelta: 1,
          durationMsDelta: 750,
          costUsdDelta: 0.01,
          nowMs: 4_000,
        });
        assert.strictEqual(durExceeded.status, "budget_exceeded");
        if (durExceeded.status === "budget_exceeded") {
          assert.strictEqual(durExceeded.event.exceededMetric, "max_duration_ms");
        }
      }).pipe(Effect.provide(makeGovTestLayer())),
  );

  it.effect(
    "opens a real B1 SteeringDecisionCard at approval_gate and blocks progression until authorized decision",
    () =>
      Effect.gen(function* () {
        const gov = yield* StepGovernance.StepGovernance;
        const decisions = yield* SteeringDecisions.SteeringDecisions;

        const gateNode: WorkflowApprovalGateNode = {
          nodeId: NODE_GATE,
          kind: "approval_gate",
          label: "Prod Deploy Gate",
          approvalGate: {
            gateId: "gate-prod-1",
            requiredRole: "owner",
            promptTitle: "Approve production deployment?",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        };

        const binding = {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "sha-head-1",
          build: "build-99",
        };

        const opened = yield* gov.openApprovalGate({
          runId: RUN_1,
          projectId: PROJECT_A,
          node: gateNode,
          requestId: REQUEST_1,
          sourceThreadId: ThreadId.make("thread-prod-1"),
          owner: OWNER_ACTOR,
          binding,
        });
        assert.isFalse(opened.duplicate);
        assert.strictEqual(
          opened.decisionId,
          StepGovernance.approvalGateDecisionId(RUN_1, NODE_GATE, "gate-prod-1"),
        );

        // Progression MUST remain blocked while decision card is open
        const beforeDecision = yield* gov.checkApprovalGate({
          decisionId: opened.decisionId,
          node: gateNode,
          headRevision: "sha-head-1",
          build: "build-99",
        });
        assert.strictEqual(beforeDecision.status, "waiting_approval");

        // Unauthorized actor cannot settle the B1 card
        const unauthErr = yield* Effect.flip(
          decisions.decide({
            commandId: CommandId.make("cmd-unauth"),
            decisionId: opened.decisionId,
            actor: SteeringAuthorId.make("dev:bob"),
            action: "approve",
            seenBinding: binding,
            rationale: "Trying to bypass",
            alternativesConsidered: [],
          }),
        );
        assert.strictEqual(unauthErr._tag, "SteeringDecisionRefused");

        // Authorized owner approves via B1 typed SteeringDecide
        yield* decisions.decide({
          commandId: CommandId.make("cmd-approve-1"),
          decisionId: opened.decisionId,
          actor: OWNER_ACTOR,
          action: "approve",
          seenBinding: binding,
          rationale: "All checks green.",
          alternativesConsidered: ["Hold until tomorrow"],
        });

        const afterDecision = yield* gov.checkApprovalGate({
          decisionId: opened.decisionId,
          node: gateNode,
          headRevision: "sha-head-1",
          build: "build-99",
        });
        assert.strictEqual(afterDecision.status, "approved");
        if (afterDecision.status === "approved") {
          assert.strictEqual(afterDecision.actor, OWNER_ACTOR);
          assert.strictEqual(afterDecision.rationale, "All checks green.");
        }

        // If build changes, approval becomes stale_approval
        const staleCheck = yield* gov.checkApprovalGate({
          decisionId: opened.decisionId,
          node: gateNode,
          headRevision: "sha-head-1",
          build: "build-100",
        });
        assert.strictEqual(staleCheck.status, "stale_approval");
      }).pipe(Effect.provide(makeGovTestLayer())),
  );

  it.effect(
    "S3-26: verifies gate decider holds requiredRole on the project and rejects developer approvals on owner gates",
    () => {
      const roles = makeFakeProjectRoleStore();
      const devActor = SteeringAuthorId.make("dev:mallory");
      const pmActor = SteeringAuthorId.make("pm:carol");
      const ownerActor = SteeringAuthorId.make("owner:alice");
      const layer = makeGovTestLayer().pipe(
        Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service)),
      );

      return Effect.gen(function* () {
        yield* roles.service.setRole({
          projectId: PROJECT_A,
          actorId: devActor,
          role: "developer",
        });
        yield* roles.service.setRole({
          projectId: PROJECT_A,
          actorId: pmActor,
          role: "pm",
        });
        yield* roles.service.setRole({
          projectId: PROJECT_A,
          actorId: ownerActor,
          role: "owner",
        });

        const gov = yield* StepGovernance.StepGovernance;
        const decisions = yield* SteeringDecisions.SteeringDecisions;

        const gateNode: WorkflowApprovalGateNode = {
          nodeId: NODE_GATE,
          kind: "approval_gate",
          label: "Owner Release Gate",
          approvalGate: {
            gateId: "gate-s3-26",
            requiredRole: "owner",
            promptTitle: "Approve release?",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        };

        const binding = {
          intentRevision: FactoryIntentRevision.make(0),
          headRevision: "sha-s3-26",
          build: "build-s3-26",
        };

        // R2-S1-05: Even if a card was opened with developer as owner, SteeringDecisions.decide
        // rejects developer immediately (not_permitted), and if a PM approves an owner gate,
        // StepGovernance.checkApprovalGate also rejects because PM does not hold required role "owner".
        const forgedDecisionId = StepGovernance.approvalGateDecisionId(
          RUN_1,
          NODE_GATE,
          "gate-s3-26",
        );
        const stepId = FactoryStepId.make(`step:${NODE_GATE}`);
        yield* decisions.open({
          decisionId: forgedDecisionId,
          projectId: PROJECT_A,
          requestId: REQUEST_1,
          stepId,
          sourceThreadId: ThreadId.make("thread-s3-26"),
          owner: devActor,
          title: "Approve release?",
          permittedActions: ["approve", "reject"],
          scopeStepIds: [stepId],
          binding,
          supersedes: null,
        });
        const devErr = yield* Effect.flip(
          decisions.decide({
            commandId: CommandId.make("cmd-dev-forged"),
            decisionId: forgedDecisionId,
            actor: devActor,
            action: "approve",
            seenBinding: binding,
            rationale: "Developer self-approving owner gate",
            alternativesConsidered: [],
          }),
        );
        assert.strictEqual(devErr._tag, "SteeringDecisionRefused");
        if (devErr._tag === "SteeringDecisionRefused") {
          assert.strictEqual(devErr.reason, "not_permitted");
        }

        // PM holds project-level `approve` permission, so decide succeeds — checkApprovalGate MUST
        // still reject because the gate requires the stronger `"owner"` role.
        yield* decisions.decide({
          commandId: CommandId.make("cmd-pm-forged"),
          decisionId: forgedDecisionId,
          actor: pmActor,
          action: "approve",
          seenBinding: binding,
          rationale: "PM attempting to approve owner gate",
          alternativesConsidered: [],
        });

        const rejected = yield* gov.checkApprovalGate({
          decisionId: forgedDecisionId,
          node: gateNode,
          headRevision: "sha-s3-26",
          build: "build-s3-26",
        });
        assert.strictEqual(rejected.status, "rejected");
        if (rejected.status === "rejected") {
          assert.include(rejected.rationale, 'does not hold required role "owner"');
        }

        // Opening via StepGovernance without explicit owner resolves the real eligible owner on the project
        const run2 = FactoryRunId.make("run-gov-s3-26-ok");
        const opened = yield* gov.openApprovalGate({
          runId: run2,
          projectId: PROJECT_A,
          node: gateNode,
          requestId: REQUEST_1,
          sourceThreadId: ThreadId.make("thread-s3-26-ok"),
          binding,
        });
        assert.strictEqual(opened.card.owner, ownerActor);

        yield* decisions.decide({
          commandId: CommandId.make("cmd-owner-legit"),
          decisionId: opened.decisionId,
          actor: ownerActor,
          action: "approve",
          seenBinding: binding,
          rationale: "Owner verified.",
          alternativesConsidered: [],
        });

        const approved = yield* gov.checkApprovalGate({
          decisionId: opened.decisionId,
          node: gateNode,
          headRevision: "sha-s3-26",
          build: "build-s3-26",
        });
        assert.strictEqual(approved.status, "approved");
      }).pipe(Effect.provide(layer));
    },
  );
});

import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  type WorkflowApprovalGateNode,
  type WorkflowStepNode,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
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
  it.effect.each([
    "cancelled",
    "cancelled child",
    "superseded",
    "replaced",
    "wrong request",
    "wrong project",
    "old build",
    "corrected brief",
    "material steering correction",
    "revoked PM",
    "current",
  ] as const)("publishes approvals only for the current request and build (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const gov = yield* StepGovernance.StepGovernance;
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const pm = {
        projectId: PROJECT_A,
        actorId: SteeringAuthorId.make("author"),
        role: "pm" as const,
      };
      const pin = {
        pmThreadId: REQUEST_1,
        pmActorId: pm.actorId,
        intentRevision: 0,
        specId: "brief",
        criteriaHash: "a".repeat(64),
      };
      const { correlationId } = yield* ledger.createCorrelation({
        ...pin,
        projectId: PROJECT_A,
        requestId: REQUEST_1,
        interpretedRunId: scenario === "replaced" ? "replacement" : RUN_1,
        status: scenario === "superseded" ? scenario : "running",
      });
      const roles = makeFakeProjectRoleStore().service;
      yield* roles.bindRequestProject(REQUEST_1, PROJECT_A);
      yield* roles.setRole(pm);
      const sql = yield* SqlClient.SqlClient;
      if (scenario === "material steering correction") yield* runFactoryMigrations();
      yield* sql`CREATE TABLE orchestration_v2_projection_threads
        (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
        (${REQUEST_1}, ${PROJECT_A}, NULL, json_object('lineage',json_object('rootThreadId',${REQUEST_1})))`;
      if (["current", "old build", "corrected brief", "revoked PM"].includes(scenario)) {
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
          correlationId,
          projectId: PROJECT_A,
          requestId: REQUEST_1,
          runId: scenario === "old build" ? "previous-run" : RUN_1,
          stepId: "build",
          attemptId: "attempt",
          workerId: "worker",
          leaseId: "lease",
          leaseFence: 1,
          baseSha: "base",
          headSha: "head",
          branchName: "factory/review",
          workspacePath: "/workspace",
          buildId: "review-build",
          buildDigest: "digest",
          changedPaths: ["index.html"],
        });
      }
      const runId = scenario === "cancelled child" ? FactoryRunId.make("child") : RUN_1;
      if (scenario === "cancelled child") {
        yield* sql`INSERT INTO factory_interpreter_runs
          (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
          definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,
          execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
          VALUES (${runId},${PROJECT_A},'child',1,${"a".repeat(64)},'{}',${JSON.stringify([NODE_GATE])},
          '{}','{}','child','running',${NODE_GATE},'[]','{}',0,0,0)`;
      }
      const opened = yield* gov
        .openApprovalGate({
          runId,
          runInput: pin,
          projectId: scenario === "wrong project" ? ProjectId.make("other") : PROJECT_A,
          ...(scenario === "cancelled child"
            ? {}
            : {
                requestId:
                  scenario === "wrong request" ? FactoryRequestId.make("other") : REQUEST_1,
              }),
          node: {
            nodeId: NODE_GATE,
            kind: "approval_gate",
            label: "Review",
            approvalGate: {
              gateId: "review",
              requiredRole: "owner",
              promptTitle: "Approve?",
              removableOnlyWithPermission: "remove_approval_gate",
            },
          },
        })
        .pipe(
          Effect.provideService(ProjectRolePort, {
            ...roles,
            listProjectMembers: (projectId) =>
              Effect.gen(function* () {
                if (scenario === "cancelled child")
                  yield* sql`UPDATE factory_interpreter_runs SET status='cancelled' WHERE run_id=${runId}`.pipe(
                    Effect.orDie,
                  );
                if (scenario === "cancelled")
                  yield* ledger
                    .updateCorrelation(correlationId, { status: "cancelled" })
                    .pipe(Effect.orDie);
                if (scenario === "corrected brief")
                  yield* ledger
                    .updateCorrelation(correlationId, { intentRevision: 1, criteriaHash: null })
                    .pipe(Effect.orDie);
                if (scenario === "material steering correction")
                  yield* sql`INSERT INTO factory_requests (request_id, intent_revision, created_at)
                    VALUES (${REQUEST_1}, 1, 1)`.pipe(Effect.orDie);
                if (scenario === "revoked PM") yield* roles.revokeRole(pm).pipe(Effect.orDie);
                return yield* roles.listProjectMembers(projectId);
              }),
          }),
          Effect.result,
        );
      if (scenario === "current") {
        assert.strictEqual(opened._tag, "Success");
        if (opened._tag === "Success") {
          assert.strictEqual(opened.success.card.binding.build, "review-build");
          assert.strictEqual(opened.success.card.requestId, REQUEST_1);
        }
        return;
      }
      assert.strictEqual(opened._tag, "Failure");
      if (opened._tag === "Failure") assert.strictEqual(opened.failure.reason, "invalid_input");
      if (scenario === "cancelled")
        assert.strictEqual(
          Option.getOrThrow(yield* ledger.getCorrelationById(correlationId)).status,
          "cancelled",
        );
      const id = StepGovernance.approvalGateDecisionId(runId, NODE_GATE, "review");
      assert.isTrue(Option.isNone(yield* decisions.get(id)));
    }).pipe(
      Effect.provide(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provideMerge(makeGovTestLayer()),
        ),
      ),
    ),
  );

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
        yield* runFactoryExecutionMigrations();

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
        });
        assert.strictEqual(afterDecision.status, "approved");
        if (afterDecision.status === "approved") {
          assert.strictEqual(afterDecision.actor, OWNER_ACTOR);
          assert.strictEqual(afterDecision.rationale, "All checks green.");
        }

        // With no build given, the gate reads the request's latest candidate: an approval of an
        // older build must not release it once a newer candidate exists.
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const { correlationId } = yield* ledger.createCorrelation({
          pmThreadId: REQUEST_1,
          pmActorId: OWNER_ACTOR,
          intentRevision: 0,
          specId: "brief",
          criteriaHash: "a".repeat(64),
          projectId: PROJECT_A,
          requestId: REQUEST_1,
          interpretedRunId: RUN_1,
          status: "running",
        });
        const candidate = (buildId: string, headSha: string) =>
          ledger.recordCandidateManifest({
            baselineFindings: [],
            correlationId,
            projectId: PROJECT_A,
            requestId: REQUEST_1,
            runId: RUN_1,
            stepId: "build",
            attemptId: "attempt-" + buildId,
            workerId: "worker",
            leaseId: "lease",
            leaseFence: 1,
            baseSha: "base",
            headSha,
            branchName: "factory/review",
            workspacePath: "/workspace",
            buildId,
            buildDigest: "digest-" + buildId,
            changedPaths: ["index.html"],
          });
        const latest = () =>
          gov
            .checkApprovalGate({ decisionId: opened.decisionId, node: gateNode })
            .pipe(Effect.map((check) => check.status));
        yield* candidate("build-99", "sha-head-1");
        assert.strictEqual(yield* latest(), "approved");
        yield* candidate("build-100", "sha-head-2");
        assert.strictEqual(yield* latest(), "stale_approval");

        // If build changes, approval becomes stale_approval
        const staleCheck = yield* gov.checkApprovalGate({
          decisionId: opened.decisionId,
          node: gateNode,
        });
        assert.strictEqual(staleCheck.status, "stale_approval");
        const sql = yield* SqlClient.SqlClient;
        for (const receipt of [null, '{"action":"approve"}']) {
          yield* sql`UPDATE factory_steering_decisions SET decide_json = ${receipt} WHERE decision_id = ${opened.decisionId}`;
          assert.strictEqual(
            (yield* gov.checkApprovalGate({ decisionId: opened.decisionId, node: gateNode }))
              .status,
            "stale_approval",
          );
          assert.isFalse(
            Option.getOrThrow(yield* decisions.getDecisionView(opened.decisionId)).approvalValid,
          );
        }
      }).pipe(
        Effect.provide(
          ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provideMerge(makeGovTestLayer()),
          ),
        ),
      ),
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

        // Simulate a persisted pre-upgrade card. The original role comes from the pinned run.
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

        const pmCommand = {
          commandId: CommandId.make("cmd-pm-forged"),
          decisionId: forgedDecisionId,
          actor: pmActor,
          action: "approve" as const,
          seenBinding: binding,
          rationale: "PM attempting to approve owner gate",
          alternativesConsidered: [],
        };
        const stale = yield* Effect.flip(decisions.decide(pmCommand));
        assert.strictEqual(
          stale._tag === "SteeringDecisionRefused" && stale.reason,
          "stale_binding",
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO factory_interpreter_runs
          (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
          definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,
          execution_context_json,pending_decision_id,pinned_at_ms,started_at_ms,updated_at_ms)
          VALUES (${RUN_1},${PROJECT_A},'owner-check',1,${"a".repeat(64)},'{}',${JSON.stringify([NODE_GATE])},
          ${JSON.stringify({ nodes: [gateNode] })},'{}','legacy','waiting_approval',${NODE_GATE},'[]','{}',${forgedDecisionId},0,0,0)`;
        const refused = yield* Effect.flip(decisions.decide(pmCommand));
        assert.strictEqual(
          refused._tag === "SteeringDecisionRefused" && refused.reason,
          "not_permitted",
        );
        assert.strictEqual(Option.getOrThrow(yield* decisions.get(forgedDecisionId)).state, "open");
        yield* decisions.decide({ ...pmCommand, actor: ownerActor, rationale: "Owner review" });
        assert.strictEqual(
          (yield* gov.checkApprovalGate({ decisionId: forgedDecisionId, node: gateNode })).status,
          "approved",
        );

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
        assert.strictEqual(opened.card.requiredRole, "owner");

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
        });
        assert.strictEqual(approved.status, "approved");
        const rejected = yield* gov.openApprovalGate({
          runId: FactoryRunId.make("run-rejected"),
          projectId: PROJECT_A,
          node: gateNode,
          requestId: REQUEST_1,
          binding,
        });
        yield* decisions.decide({
          ...pmCommand,
          actor: ownerActor,
          decisionId: rejected.decisionId,
          commandId: CommandId.make("cmd-owner-reject"),
          action: "reject",
        });
        const checkRejected = gov.checkApprovalGate({
          decisionId: rejected.decisionId,
          node: gateNode,
        });
        assert.strictEqual((yield* checkRejected).status, "rejected");
        yield* roles.service.bindRequestProject(REQUEST_1, ProjectId.make("project:other"));
        assert.strictEqual(
          (yield* gov.checkApprovalGate({ decisionId: opened.decisionId, node: gateNode })).status,
          "stale_approval",
        );
        assert.strictEqual((yield* checkRejected).status, "stale_approval");
        yield* roles.service.bindRequestProject(REQUEST_1, PROJECT_A);
        assert.strictEqual((yield* checkRejected).status, "rejected");
        yield* roles.service.revokeRole({
          projectId: PROJECT_A,
          actorId: ownerActor,
          role: "owner",
        });
        // Membership changes must not turn a retry into a different card.
        const replay = yield* gov.openApprovalGate({
          runId: run2,
          projectId: PROJECT_A,
          node: gateNode,
          requestId: REQUEST_1,
          sourceThreadId: ThreadId.make("thread-s3-26-ok"),
          binding,
        });
        assert.isTrue(replay.duplicate);
        assert.strictEqual(replay.card.owner, ownerActor);
        const revoked = yield* gov.checkApprovalGate({
          decisionId: opened.decisionId,
          node: gateNode,
        });
        assert.strictEqual(revoked.status, "stale_approval");
        assert.strictEqual((yield* checkRejected).status, "stale_approval");
        const legacyRevoked = yield* gov.checkApprovalGate({
          decisionId: forgedDecisionId,
          node: gateNode,
        });
        assert.strictEqual(legacyRevoked.status, "stale_approval");
      }).pipe(Effect.provide(layer));
    },
  );
});

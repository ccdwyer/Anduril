// oxlint-disable effecttsgo/node-builtin-import -- Mobile coverage reads a real repository's tree.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  CriterionId,
  waiverDecisionId as makeWaiverDecisionId,
} from "@t3tools/contracts/factoryEvidence";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { SteeringCommandId } from "@t3tools/contracts/factorySteeringRpc";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import * as ExecutionLedgerStore from "../../execution/ExecutionLedgerStore.ts";
import { personLooks } from "../../execution/PersonLook.ts";
import { readProjectJudgment } from "../../execution/ProjectJudgment.ts";
import { FeatureApprovalGate, type FeatureApproval } from "../../features/FeatureScheduler.ts";
import { runFactoryFeatureMigrations } from "../../features/FeatureMigrations.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import * as SteeringDecisions from "../../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../../steering/testing/FakeSteeringCoordinator.ts";
import * as DecisionRpc from "./DecisionRpc.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as ServerConfig from "../../../config.ts";
import { rerunCandidateVerification } from "../../verification/CandidateRerun.ts";
import { runBugfixProofMigrations } from "../../verification/BugfixProofMigrations.ts";
import { COMPARISON_LIMIT_MS, shownChanges } from "../../verification/ShownChanges.ts";
import { ArtifactStorePort } from "../artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../verdicts/VerdictPort.ts";
import * as ArtifactStore from "../artifacts/ArtifactStore.ts";
import { checkCandidateProof } from "../checkCandidateProof.ts";
import { runFactoryEvidenceMigrations } from "../EvidenceMigrations.ts";
import { runFactoryPluginMigrations } from "../../plugins/host/PluginMigrations.ts";
import * as VerdictStore from "../verdicts/VerdictStore.ts";

const REQUEST_ID = FactoryRequestId.make("req:dec-rpc");
const STEP_A = FactoryStepId.make("step:a");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const OWNER = SteeringAuthorId.make("environment-owner");
const REV_0 = FactoryIntentRevision.make(0);

const testLayer = DecisionRpc.layer.pipe(
  Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
  Layer.provideMerge(SteeringDecisions.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
  ),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect(
  "lists decisions for a request, stamps actor from SteeringIdentity on decide, and refuses MCP sessions",
  () =>
    Effect.gen(function* () {
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const rpc = yield* DecisionRpc.DecisionRpc;

      const ownerSession = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      const decisionId = SteeringDecisionId.make("dec:rpc-1");
      // No build is bound: approving a bound build is covered by the verified-build cases below.
      const binding = { intentRevision: REV_0, headRevision: null, build: null };

      yield* decisions.open({
        decisionId,
        requestId: REQUEST_ID,
        projectId: TrimmedNonEmptyString.make("proj:demo"),
        stepId: STEP_A,
        sourceThreadId: ThreadId.make("thread:demo"),
        title: TrimmedNonEmptyString.make("Ship verified preview"),
        owner: OWNER,
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_A],
        binding,
        supersedes: null,
      });

      // MCP session cannot settle a decision card.
      const denied = yield* Effect.flip(
        rpc.decide(
          {
            commandId: SteeringCommandId.make("cmd:dec-mcp"),
            decisionId,
            action: "approve",
            seenBinding: binding,
            projectJudgment: { candidateId: "candidate", criterionIds: ["one"] },
            rationale: "Agent attempt",
            alternativesConsidered: [],
          },
          mcpSession,
        ),
      );
      assert.strictEqual(denied.reason, "not_permitted");

      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      yield* ledger.createCorrelation({
        projectId: "proj:demo",
        requestId: REQUEST_ID,
        interpretedRunId: "run:approved",
        intentRevision: REV_0,
      });
      const approve = rpc.decide(
        {
          commandId: SteeringCommandId.make("cmd:dec-owner"),
          decisionId,
          action: "approve",
          seenBinding: binding,
          rationale: "All criteria passed with visual evidence.",
          alternativesConsidered: ["Wait for secondary audit", "Reject and rebuild"],
        },
        ownerSession,
      );
      yield* sql`CREATE TRIGGER fail_wakeup BEFORE INSERT ON factory_approval_wakeups
        BEGIN SELECT RAISE(ABORT, 'wakeup storage unavailable'); END`;
      assert.strictEqual((yield* Effect.flip(approve)).reason, "store");
      assert.strictEqual(
        Option.getOrThrow(yield* decisions.getDecisionView(decisionId)).state,
        "open",
      );
      yield* sql`DROP TRIGGER fail_wakeup`;
      const settled = yield* approve;
      assert.isFalse(settled.duplicate);
      assert.isTrue((yield* approve).duplicate);
      assert.deepStrictEqual(
        yield* sql`SELECT decision_id, interpreted_run_id, status FROM factory_approval_wakeups`,
        [{ decision_id: decisionId, interpreted_run_id: "run:approved", status: "pending" }],
      );
      assert.strictEqual(settled.decision.state, "closed");
      assert.strictEqual(settled.decision.action, "approve");
      assert.strictEqual(settled.decision.rationale, "All criteria passed with visual evidence.");
      assert.deepStrictEqual(settled.decision.alternativesConsidered, [
        "Wait for secondary audit",
        "Reject and rebuild",
      ]);
      assert.isTrue(settled.decision.approvalValid);

      const listed = yield* rpc.listDecisionsForRequest({ requestId: REQUEST_ID }, ownerSession);
      assert.strictEqual(listed.decisions.length, 1);
      assert.strictEqual(listed.decisions[0]?.decisionId, decisionId);

      const fetched = yield* rpc.getDecision({ decisionId }, ownerSession);
      assert.deepStrictEqual(fetched.decision, settled.decision);
    }).pipe(
      Effect.provide(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provideMerge(testLayer)),
      ),
    ),
);

it.effect(
  "a legacy gate card's role is checked before anything about its build, without the build record",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const project = ProjectId.make("proj:legacy-gates");
    const approver = SteeringAuthorId.make("approver:legacy");
    const session = {
      subject: "user:legacy-approver",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const layer = DecisionRpc.layer.pipe(
      Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roleStore.service)),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    return Effect.gen(function* () {
      roleStore.registerPrincipal({
        subject: session.subject,
        actorId: approver,
        displayName: "Legacy approver",
      });
      yield* roleStore.service.setRole({
        projectId: project,
        actorId: approver,
        role: "gate_approver",
      });
      yield* roleStore.service.bindRequestProject(REQUEST_ID, project);
      const sql = yield* SqlClient.SqlClient;
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const rpc = yield* DecisionRpc.DecisionRpc;
      const binding = { intentRevision: REV_0, headRevision: null, build: null };
      // One gate names its role in its owner; the other's role is pinned in the waiting run.
      yield* sql`CREATE TABLE factory_interpreter_runs(
        run_id TEXT, project_id TEXT, current_node_id TEXT, pending_decision_id TEXT, status TEXT,
        definition_snapshot_json TEXT)`;
      yield* sql`INSERT INTO factory_interpreter_runs VALUES ('run:pinned', ${project}, 'review',
        'gate:run:pinned:review:release', 'waiting_approval',
        ${JSON.stringify({
          nodes: [
            {
              nodeId: "review",
              kind: "approval_gate",
              approvalGate: { gateId: "release", requiredRole: "owner" },
            },
          ],
        })})`;
      let n = 0;
      for (const [decisionId, owner] of [
        ["gate:run:named:review:release", "role:owner"],
        ["gate:run:pinned:review:release", "owner:someone"],
      ] as const) {
        yield* decisions.open({
          decisionId: SteeringDecisionId.make(decisionId),
          requestId: REQUEST_ID,
          projectId: project,
          stepId: STEP_A,
          sourceThreadId: ThreadId.make("thread:legacy"),
          title: TrimmedNonEmptyString.make("Release"),
          owner: SteeringAuthorId.make(owner),
          permittedActions: ["approve", "reject"],
          scopeStepIds: [STEP_A],
          binding,
          supersedes: null,
        });
        for (const action of ["approve", "reject"] as const) {
          const refused = yield* Effect.flip(
            rpc.decide(
              {
                commandId: SteeringCommandId.make(`cmd:legacy:${++n}`),
                decisionId: SteeringDecisionId.make(decisionId),
                action,
                seenBinding: binding,
                rationale: "Looks fine",
                alternativesConsidered: [],
              },
              session,
            ),
          );
          assert.strictEqual(refused.reason, "not_permitted", `${decisionId} ${action}`);
          assert.strictEqual(refused.message, "A project owner must decide this.");
        }
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "R2-S1-09: authorizes decide via ProjectRolePort (allowing second approver & role:<requiredRole> gates, denying other projects)",
  () => {
    const roleStore = makeFakeProjectRoleStore();
    const projectA = ProjectId.make("proj:gate-a");
    const projectB = ProjectId.make("proj:gate-b");
    const approver1 = SteeringAuthorId.make("approver:1");
    const approver2 = SteeringAuthorId.make("approver:2");
    const outsider = SteeringAuthorId.make("owner:b");

    const approver2Session = {
      subject: "user:approver2",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const outsiderSession = {
      subject: "user:outsider",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };

    const roleLayer = Layer.succeed(ProjectRolePort, roleStore.service);
    const layer = DecisionRpc.layer.pipe(
      Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(roleLayer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );

    return Effect.gen(function* () {
      roleStore.registerPrincipal({
        subject: "user:approver1",
        actorId: approver1,
        displayName: "Approver 1",
      });
      roleStore.registerPrincipal({
        subject: "user:approver2",
        actorId: approver2,
        displayName: "Approver 2",
      });
      roleStore.registerPrincipal({
        subject: "user:outsider",
        actorId: outsider,
        displayName: "Outsider",
      });
      yield* roleStore.service.setRole({
        projectId: projectA,
        actorId: approver1,
        role: "gate_approver",
      });
      yield* roleStore.service.setRole({
        projectId: projectA,
        actorId: approver2,
        role: "gate_approver",
      });
      yield* roleStore.service.setRole({ projectId: projectB, actorId: outsider, role: "owner" });
      yield* roleStore.service.bindRequestProject(REQUEST_ID, projectA);

      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const rpc = yield* DecisionRpc.DecisionRpc;
      // Role checks only; approving a bound build is covered by the verified-build cases below.
      const binding = { intentRevision: REV_0, headRevision: null, build: null };

      // A general approver must never consume an owner-only workflow decision.
      const findings = SteeringDecisionId.make("gate:repo-review:inspect:findings");
      yield* decisions.open({
        decisionId: findings,
        requestId: REQUEST_ID,
        projectId: projectA,
        stepId: STEP_A,
        sourceThreadId: ThreadId.make(REQUEST_ID),
        title: "Accept findings?",
        owner: approver1,
        requiredRole: "owner",
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_A],
        binding,
        supersedes: null,
      });
      const command = {
        commandId: SteeringCommandId.make("cmd:findings"),
        decisionId: findings,
        seenBinding: binding,
        rationale: "Checked evidence",
        alternativesConsidered: [],
      };
      for (const action of ["reject", "approve"] as const) {
        const refused = yield* Effect.flip(rpc.decide({ ...command, action }, approver2Session));
        assert.strictEqual(refused.reason, "not_permitted");
        assert.strictEqual(Option.getOrThrow(yield* decisions.get(findings)).state, "open");
      }
      yield* roleStore.service.setRole({ projectId: projectA, actorId: approver2, role: "owner" });
      // The refusals above ran without the build record, so the role was checked first. A gate
      // approval needs that record, which production always provides.
      yield* runFactoryExecutionMigrations();
      const accepted = yield* rpc
        .decide({ ...command, action: "approve" }, approver2Session)
        .pipe(Effect.provide(ExecutionLedgerStore.layerWith({ checkBuilds: false })));
      assert.strictEqual(accepted.decision.action, "approve");
      yield* roleStore.service.revokeRole({
        projectId: projectA,
        actorId: approver2,
        role: "owner",
      });

      const legacyOwnerId = SteeringDecisionId.make("dec:legacy-role");
      yield* decisions.open({
        decisionId: legacyOwnerId,
        requestId: REQUEST_ID,
        projectId: projectA,
        stepId: STEP_A,
        sourceThreadId: ThreadId.make("thread:demo"),
        title: "Owner review",
        owner: SteeringAuthorId.make("role:owner"),
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_A],
        binding,
        supersedes: null,
      });
      for (const action of ["reject", "approve"] as const) {
        const denied = yield* Effect.flip(
          rpc.decide(
            {
              ...command,
              commandId: SteeringCommandId.make("cmd:legacy-role"),
              decisionId: legacyOwnerId,
              action,
            },
            approver2Session,
          ),
        );
        assert.strictEqual(denied.reason, "not_permitted");
      }
      assert.strictEqual(Option.getOrThrow(yield* decisions.get(legacyOwnerId)).state, "open");

      // Gate owned by `role:gate_approver` placeholder (no member existed when opened).
      const placeholderGateId = SteeringDecisionId.make("dec:placeholder-gate");
      yield* decisions.open({
        decisionId: placeholderGateId,
        requestId: REQUEST_ID,
        projectId: projectA,
        stepId: STEP_A,
        sourceThreadId: ThreadId.make("thread:demo"),
        title: TrimmedNonEmptyString.make("Approve placeholder gate"),
        owner: SteeringAuthorId.make("role:gate_approver"),
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_A],
        binding,
        supersedes: null,
      });

      // Outsider from project B is denied.
      const denied = yield* Effect.flip(
        rpc.decide(
          {
            commandId: SteeringCommandId.make("cmd:outsider-decide"),
            decisionId: placeholderGateId,
            action: "approve",
            seenBinding: binding,
            rationale: "Cross-project attempt",
            alternativesConsidered: [],
          },
          outsiderSession,
        ),
      );
      assert.strictEqual(denied.reason, "not_permitted");

      // Approver 2 (authorized on project A) CAN decide the `role:gate_approver` gate!
      const settled = yield* rpc.decide(
        {
          commandId: SteeringCommandId.make("cmd:approver2-decide"),
          decisionId: placeholderGateId,
          action: "approve",
          seenBinding: binding,
          rationale: "Approved by second approver",
          alternativesConsidered: [],
        },
        approver2Session,
      );
      assert.strictEqual(settled.decision.action, "approve");
      assert.isTrue(settled.decision.approvalValid);

      const list = rpc.listDecisionsForRequest({ requestId: REQUEST_ID }, approver2Session);
      assert.isNotEmpty((yield* list).decisions);
      const read = decisions.listForRequest;
      vi.spyOn(decisions, "listForRequest").mockImplementationOnce((id) =>
        read(id).pipe(
          Effect.tap(() =>
            roleStore.service
              .revokeRole({ projectId: projectA, actorId: approver2 })
              .pipe(Effect.orDie),
          ),
        ),
      );
      assert.strictEqual((yield* Effect.flip(list)).reason, "not_permitted");
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["approve", "reject"] as const)(
  "wakes only the current pending gate on %s",
  (action) =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const decisions = yield* SteeringDecisions.SteeringDecisions;
      const rpc = yield* DecisionRpc.DecisionRpc;
      const { correlationId } = yield* ledger.createCorrelation({
        projectId: "proj:demo",
        requestId: REQUEST_ID,
        interpretedRunId: "run:new",
        intentRevision: REV_0,
      });
      yield* sql`CREATE TABLE factory_interpreter_runs(
      run_id TEXT, project_id TEXT, current_node_id TEXT, pending_decision_id TEXT, status TEXT)`;
      yield* sql`INSERT INTO factory_interpreter_runs VALUES
      ('run:new', 'proj:demo', 'a', 'gate:run:new:a:ship', 'waiting_approval')`;
      const binding = { intentRevision: REV_0, headRevision: null, build: null };
      const decide = Effect.fn("test.decide")(function* (run: string) {
        const decisionId = SteeringDecisionId.make(`gate:run:${run}:a:ship`);
        yield* decisions
          .open({
            decisionId,
            requestId: REQUEST_ID,
            projectId: TrimmedNonEmptyString.make("proj:demo"),
            stepId: STEP_A,
            sourceThreadId: ThreadId.make("thread:demo"),
            title: TrimmedNonEmptyString.make("Ship"),
            owner: OWNER,
            permittedActions: ["approve", "reject"],
            scopeStepIds: [STEP_A],
            binding,
            supersedes: null,
          })
          .pipe(Effect.orDie);
        return yield* rpc.decide(
          {
            commandId: SteeringCommandId.make(`cmd:${run}`),
            decisionId,
            action,
            seenBinding: binding,
            rationale: "Reviewed",
            alternativesConsidered: [],
          },
          { subject: "user:owner", scopes: [AuthOrchestrationOperateScope] },
        );
      });
      // A run that is still running, such as one stopped at a check, has nothing to approve or reject.
      for (const pending of ["gate:run:new:a:ship", null]) {
        yield* sql`UPDATE factory_interpreter_runs SET status='running',pending_decision_id=${pending}`;
        assert.strictEqual((yield* Effect.flip(decide("new"))).reason, "stale_binding");
      }
      yield* sql`UPDATE factory_interpreter_runs
        SET status='waiting_approval',pending_decision_id='gate:run:new:a:ship'`;
      assert.isEmpty(yield* sql`SELECT decision_id FROM factory_approval_wakeups`);
      const settled = yield* decide("new");
      assert.strictEqual(settled.decision.action, action);
      assert.strictEqual(settled.decision.approvalValid, action === "approve");
      assert.deepStrictEqual(
        yield* sql`SELECT decision_id, interpreted_run_id FROM factory_approval_wakeups`,
        [{ decision_id: "gate:run:new:a:ship", interpreted_run_id: "run:new" }],
      );
      assert.strictEqual((yield* Effect.flip(decide("old"))).reason, "stale_binding");
      assert.strictEqual(
        Option.getOrThrow(
          yield* decisions.getDecisionView(SteeringDecisionId.make("gate:run:old:a:ship")),
        ).state,
        "open",
      );
      for (const status of [
        "cancelled",
        "failed",
        "budget_exceeded",
        "timed_out",
        "merged",
        "superseded",
      ]) {
        const runId = `run:${status}`;
        const decisionId = SteeringDecisionId.make(`gate:${runId}:a:ship`);
        yield* ledger.updateCorrelation(correlationId, { interpretedRunId: runId, status });
        yield* sql`INSERT INTO factory_interpreter_runs VALUES
          (${runId}, 'proj:demo', 'a', ${decisionId}, 'waiting_approval')`;
        assert.strictEqual((yield* Effect.flip(decide(status))).reason, "stale_binding");
        assert.strictEqual(
          Option.getOrThrow(yield* decisions.getDecisionView(decisionId)).state,
          "open",
        );
      }
      assert.deepStrictEqual(yield* sql`SELECT decision_id FROM factory_approval_wakeups`, [
        { decision_id: "gate:run:new:a:ship" },
      ]);
    }).pipe(
      Effect.provide(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provideMerge(testLayer)),
      ),
    ),
);

it.effect("keeps a PM release open until the latest exact build passes verification", () =>
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    yield* runFactoryExecutionMigrations();
    const sql = yield* SqlClient.SqlClient;
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    const rpc = yield* DecisionRpc.DecisionRpc;
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    const projectId = "proj:demo";
    const runId = "run:starter";
    const stepId = FactoryStepId.make("step:review");
    const decisionId = SteeringDecisionId.make("gate:run:starter:review:release");
    const { correlationId } = yield* ledger.createCorrelation({
      projectId,
      requestId: REQUEST_ID,
      pmThreadId: REQUEST_ID,
      interpretedRunId: runId,
      workflowId: "factory.intake.triage",
      intentRevision: REV_0,
    });
    const manifest = {
      projectId,
      correlationId,
      requestId: REQUEST_ID,
      runId,
      stepId: "step:build",
      attemptId: ATTEMPT_1,
      workerId: "local",
      leaseId: "lease",
      leaseFence: 1,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      branchName: "candidate",
      workspacePath: "/repo",
      buildId: "build-9",
      buildDigest: "c".repeat(64),
      changedPaths: ["index.html"],
      status: "committed",
    };
    yield* ledger.recordCandidateManifest({ baselineFindings: [], ...manifest, nowMs: 1 });
    const binding = {
      intentRevision: REV_0,
      headRevision: TrimmedNonEmptyString.make(manifest.headSha),
      build: TrimmedNonEmptyString.make(manifest.buildId),
    };
    yield* decisions.open({
      decisionId,
      requestId: REQUEST_ID,
      projectId: TrimmedNonEmptyString.make(projectId),
      stepId,
      sourceThreadId: ThreadId.make(REQUEST_ID),
      title: TrimmedNonEmptyString.make("Approve build"),
      owner: OWNER,
      permittedActions: ["approve", "reject"],
      scopeStepIds: [stepId],
      binding,
      supersedes: null,
    });
    const approve = rpc.decide(
      {
        commandId: SteeringCommandId.make("cmd:release"),
        decisionId,
        action: "approve",
        seenBinding: binding,
        rationale: "Reviewed",
        alternativesConsidered: [],
      },
      {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      },
    );
    const blocked = Effect.gen(function* () {
      assert.strictEqual((yield* Effect.flip(approve)).reason, "stale_binding");
      assert.strictEqual(
        (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
        "open",
      );
    });
    yield* blocked;
    yield* sql`UPDATE factory_candidate_jobs SET status='blocked'`;
    yield* blocked;
    const detached = "This build was made on the old computer. Build it again to add it here.";
    yield* sql`UPDATE factory_candidate_jobs SET detail=${detached}`;
    assert.strictEqual((yield* Effect.flip(approve)).message, detached);
    yield* blocked;
    yield* sql`UPDATE factory_candidate_jobs SET detail=NULL`;
    yield* sql`INSERT INTO factory_candidate_job_history
      (candidate_id, intent_revision, status, claimed_at_ms, detail, rerun_command_id, rerun_by, rerun_at_ms)
      SELECT candidate_id, intent_revision, status, claimed_at_ms, detail, 'rerun:' || candidate_id, 'owner', 0
      FROM factory_candidate_jobs`;
    yield* sql`UPDATE factory_candidate_jobs SET status='verified', intent_revision=1`;
    yield* blocked;
    yield* sql`UPDATE factory_candidate_jobs SET intent_revision=0`;
    yield* sql`INSERT INTO factory_requests(request_id,intent_revision,created_at) VALUES (${REQUEST_ID},1,0)`;
    yield* blocked;
    yield* sql`UPDATE factory_requests SET intent_revision=0`;
    const rolledBack = yield* Effect.flip(
      sql.withTransaction(
        Effect.gen(function* () {
          const newer = yield* ledger.recordCandidateManifest({
            baselineFindings: [],
            ...manifest,
            buildId: "build-10",
            nowMs: 2,
          });
          yield* sql`UPDATE factory_candidate_jobs SET status='verified' WHERE candidate_id=${newer.candidateId}`;
          yield* blocked;
          return yield* Effect.fail("discard newer build fixture");
        }),
      ),
    );
    assert.strictEqual(rolledBack, "discard newer build fixture");
    // A job row alone cannot replace readable verdicts and artifacts.
    yield* blocked;
  }).pipe(
    Effect.provide(
      Layer.merge(
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
        FactoryCoordinator.layer,
      ).pipe(Layer.provideMerge(testLayer)),
    ),
  ),
);

const PROOF_TEXT = "checkout proof";
const PROOF_SHA256 = "387af42d4ada67b9a8e8c3640b206ed90d828b57ef021ba12045a031fb909a98";
const RECAPTURED_TEXT = "checkout proof, recaptured";
const RECAPTURED_SHA256 = "c261bd2a4a2deeea7b0947d8a8cc6c48494ae68cdcee25dc880b45b6ae9bd02d";

const proofLayer = Layer.merge(
  ExecutionLedgerStore.layerWith({ checkBuilds: false }),
  FactoryCoordinator.layer,
).pipe(
  Layer.provideMerge(
    DecisionRpc.layer.pipe(
      Layer.provideMerge(DecisionRpc.decisionReadPortLayer),
      Layer.provideMerge(VerdictStore.layer),
      Layer.provideMerge(ArtifactStore.layer),
      Layer.provideMerge(SteeringDecisions.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
      Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
      Layer.provideMerge(
        FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-decision-proof-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

/** A verified release whose proof is readable by `reader`; `beforeCommit` runs before pinning. */
const verifiedRelease = (
  reader: SteeringAuthorId,
  beforeCommit: Effect.Effect<void, never, SqlClient.SqlClient> = Effect.void,
  /** `intake`: started outside PM chat (webhook or connector), so no PM thread is bound. */
  origin: "pm" | "intake" = "pm",
  /** The card approving the build: the named release gate, a recipe's PR gate, or a plain card. */
  shape: "release" | "approve_pr" | "dec" = "release",
  /** Binds the card to a head or build other than the verified candidate's; `candidate` moves its checkout. */
  bound: {
    readonly headRevision?: string;
    readonly build?: string;
    readonly candidate?: { readonly workspacePath: string; readonly headSha: string };
    readonly expectation?: string;
  } = {},
  requestId: FactoryRequestId = REQUEST_ID,
) =>
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    yield* runFactoryExecutionMigrations();
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    const rpc = yield* DecisionRpc.DecisionRpc;
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    const artifacts = yield* ArtifactStorePort;
    const verdicts = yield* VerdictPort;
    const projectId = "proj:proof";
    const runId = FactoryRunId.make("run:proof");
    const stepId = FactoryStepId.make(shape === "approve_pr" ? "step:approve_pr" : "step:review");
    const decisionId = SteeringDecisionId.make(
      shape === "release"
        ? "gate:run:proof:review:release"
        : shape === "approve_pr"
          ? "gate:run:proof:approve_pr:gate.approve_pr"
          : "dec:proof-review",
    );
    const { correlationId } = yield* ledger.createCorrelation({
      projectId,
      requestId: requestId,
      pmThreadId: origin === "pm" ? requestId : null,
      interpretedRunId: runId,
      workflowId: "factory.intake.triage",
      intentRevision: REV_0,
    });
    const manifest = {
      projectId,
      correlationId,
      requestId: requestId,
      runId,
      stepId: "step:build",
      attemptId: ATTEMPT_1,
      workerId: "local",
      leaseId: "lease",
      leaseFence: 1,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      branchName: "candidate",
      workspacePath: "/repo",
      ...bound.candidate,
      buildId: "build-9",
      buildDigest: "c".repeat(64),
      changedPaths: ["index.html"],
      status: "committed",
    };
    yield* beforeCommit;
    const candidate = yield* ledger.recordCandidateManifest({
      baselineFindings: [],
      ...manifest,
      nowMs: 1,
    });
    yield* sql`INSERT INTO factory_requests(request_id,intent_revision,created_at) VALUES (${requestId},0,0)`;
    const criterion = {
      criterionId: CriterionId.make("crit:checkout"),
      requestId: requestId,
      intentRevision: REV_0,
      platform: "web" as const,
      title: TrimmedNonEmptyString.make("Checkout"),
      expectationText: TrimmedNonEmptyString.make(bound.expectation ?? "Checkout is visible"),
      textSha256: PROOF_SHA256,
      scopeStepIds: [stepId] as const,
      createdAtMs: 0,
    };
    yield* verdicts.freezeCriteria({
      requestId: requestId,
      intentRevision: REV_0,
      criteria: [criterion],
    });
    const proof = yield* artifacts.record({
      requestId: requestId,
      runId,
      stepId,
      kind: "console_log",
      mimeType: "text/plain",
      binding: {
        buildId: TrimmedNonEmptyString.make(manifest.buildId),
        headRevision: TrimmedNonEmptyString.make(manifest.headSha),
        attemptId: ATTEMPT_1,
        criterionId: criterion.criterionId,
        toolCallId: TrimmedNonEmptyString.make("tool:checkout"),
        contentSha256: PROOF_SHA256,
        intentRevision: REV_0,
        viewers: [reader],
      },
      bytes: new TextEncoder().encode(PROOF_TEXT),
    });
    yield* verdicts.submit({
      criterionId: criterion.criterionId,
      requestId: requestId,
      runId,
      attemptId: ATTEMPT_1,
      intentRevision: REV_0,
      headRevision: manifest.headSha,
      buildId: manifest.buildId,
      pluginName: "factory.verifier.web",
      pluginVersion: "1.0.0",
      verdict: "pass",
      executed: true,
      expectedSummary: criterion.expectationText,
      observedSummary: "Checkout is visible",
      artifactIds: [proof.artifactId],
    });
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    const proofFor = (viewerActorId: SteeringAuthorId) =>
      checkCandidateProof(
        candidate,
        { viewerActorId, expectedIntentRevision: REV_0 },
        verdicts,
        artifacts,
      ).pipe(Effect.map((result) => result.blockingReasons));
    const rerun = (commandId: string) =>
      rerunCandidateVerification({
        candidateId: candidate.candidateId,
        commandId,
        actorId: OWNER,
      });
    const binding = {
      intentRevision: REV_0,
      headRevision: TrimmedNonEmptyString.make(bound.headRevision ?? manifest.headSha),
      build: TrimmedNonEmptyString.make(bound.build ?? manifest.buildId),
    };
    yield* decisions.open({
      decisionId,
      requestId: requestId,
      projectId: TrimmedNonEmptyString.make(projectId),
      stepId,
      sourceThreadId: ThreadId.make(origin === "pm" ? requestId : `thread:${runId}`),
      title: TrimmedNonEmptyString.make("Approve build"),
      owner: OWNER,
      permittedActions: ["approve", "reject"],
      scopeStepIds: [stepId],
      binding,
      supersedes: null,
    });
    const decide = rpc.decide(
      {
        commandId: SteeringCommandId.make("cmd:release"),
        decisionId,
        action: "approve",
        seenBinding: binding,
        rationale: "Reviewed",
        alternativesConsidered: [],
      },
      {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      },
    );
    const approve = Effect.flip(decide);
    return {
      sql,
      fs,
      config,
      decisions,
      ledger,
      artifacts,
      verdicts,
      candidate,
      criterion,
      proof,
      manifest,
      runId,
      stepId,
      decisionId,
      proofFor,
      rerun,
      decide,
      approve,
      rpc,
      projectId,
    };
  });

it.effect("approves a website a person judges only with their tick for that exact build", () => {
  const roles = makeFakeProjectRoleStore();
  roles.registerPrincipal({ subject: "user:owner", actorId: OWNER, displayName: "Owner" });
  return Effect.gen(function* () {
    const release = yield* verifiedRelease(OWNER, Effect.void, "pm", "release", {
      expectation: lookSentence + "The order button is green",
    });
    const { sql, rpc, decisions, ledger, candidate, criterion, manifest, decisionId, projectId } =
      release;
    yield* roles.service.setRole({
      projectId: ProjectId.make(projectId),
      actorId: OWNER,
      role: "owner",
    });
    yield* roles.service.bindRequestProject(REQUEST_ID, ProjectId.make(projectId));
    yield* sql`CREATE TABLE factory_interpreter_runs(
      run_id TEXT, project_id TEXT, current_node_id TEXT, pending_decision_id TEXT, status TEXT,
      definition_snapshot_json TEXT)`;
    yield* sql`INSERT INTO factory_interpreter_runs VALUES ('run:proof', ${projectId}, 'review',
      ${decisionId}, 'waiting_approval',
      ${JSON.stringify({
        nodes: [
          {
            nodeId: "review",
            kind: "approval_gate",
            approvalGate: { gateId: "release", requiredRole: "owner" },
          },
        ],
      })})`;
    yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const approve = (
      projectJudgment?: { candidateId: string; criterionIds: string[] },
      subject = "user:owner",
    ) =>
      rpc.decide(
        {
          commandId: SteeringCommandId.make("cmd:look"),
          decisionId,
          action: "approve",
          seenBinding: {
            intentRevision: REV_0,
            headRevision: TrimmedNonEmptyString.make(manifest.headSha),
            build: TrimmedNonEmptyString.make(manifest.buildId),
          },
          ...(projectJudgment ? { projectJudgment } : {}),
          rationale: "",
          alternativesConsidered: [],
        },
        { subject, scopes },
      );
    const { candidateId } = candidate;
    const ticked = { candidateId, criterionIds: [String(criterion.criterionId)] };
    for (const tick of [
      undefined,
      { ...ticked, candidateId: "another-build" },
      { candidateId, criterionIds: [] },
      { candidateId, criterionIds: ["another-sentence"] },
    ]) {
      const refused = yield* Effect.flip(approve(tick));
      assert.strictEqual(refused.reason, "stale_binding");
      assert.include(refused.message, "A person has to look at this build first.");
    }
    assert.strictEqual(
      (yield* Effect.flip(approve(ticked, MCP_CLIENT_SUBJECT))).reason,
      "not_permitted",
    );
    // A page that shows errors stays failed, whatever a person ticks.
    yield* sql`UPDATE factory_candidate_jobs SET status='failed'`;
    assert.strictEqual((yield* Effect.flip(approve(ticked))).reason, "stale_binding");
    yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
    // The page's own proof is still needed beside the tick.
    yield* sql`UPDATE factory_evidence_verdicts SET invalidated_at_ms=1`;
    assert.strictEqual((yield* Effect.flip(approve(ticked))).reason, "stale_binding");
    yield* sql`UPDATE factory_evidence_verdicts SET invalidated_at_ms=NULL`;
    assert.deepStrictEqual(yield* sql`SELECT * FROM factory_project_judgments`, []);
    assert.isUndefined((yield* readProjectJudgment(sql, candidate))?.confirmed);

    const { decision } = yield* approve(ticked);
    assert.strictEqual(decision.action, "approve");
    assert.isTrue(decision.approvalValid);
    assert.strictEqual((yield* readProjectJudgment(sql, candidate))?.confirmed?.actor, OWNER);
    assert.deepStrictEqual([...(yield* personLooks(sql, [candidateId]))], [[candidateId, OWNER]]);
    assert.isTrue(Option.getOrThrow(yield* decisions.getDecisionView(decisionId)).approvalValid);

    const rebuilt = yield* ledger.recordCandidateManifest({
      baselineFindings: [],
      ...manifest,
      buildId: "build-10",
      nowMs: 2,
    });
    yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'
      WHERE candidate_id=${rebuilt.candidateId}`;
    assert.isUndefined((yield* readProjectJudgment(sql, rebuilt))?.confirmed);
  }).pipe(
    Effect.provide(
      proofLayer.pipe(Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service))),
    ),
  );
});

it.effect.each(["passed", "excepted", "waiver", "reject"] as const)(
  "asks for a note unless the approved build passed every check (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { decisions, verdicts, decisionId, rpc, criterion, manifest, proof, projectId, runId } =
        yield* verifiedRelease(OWNER);
      yield* waitingRun("review", decisionId);
      const session = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const binding = {
        intentRevision: REV_0,
        headRevision: TrimmedNonEmptyString.make(manifest.headSha),
        build: TrimmedNonEmptyString.make(manifest.buildId),
      };
      const waive = CommandId.make("cmd:waive");
      const failed =
        kind === "excepted"
          ? yield* verdicts.submit({
              criterionId: criterion.criterionId,
              requestId: REQUEST_ID,
              runId,
              attemptId: ATTEMPT_1,
              intentRevision: REV_0,
              headRevision: manifest.headSha,
              buildId: manifest.buildId,
              pluginName: "factory.verifier.web",
              pluginVersion: "1.0.0",
              verdict: "fail",
              executed: true,
              expectedSummary: criterion.expectationText,
              observedSummary: "Checkout is missing",
              artifactIds: [proof.artifactId],
            })
          : undefined;
      const waiverId = makeWaiverDecisionId({
        ...(failed ? { verdictId: failed.verdictId } : {}),
        runId,
        criterionId: criterion.criterionId,
        commandId: waive,
      });
      if (kind === "excepted" || kind === "waiver")
        yield* decisions.open({
          decisionId: waiverId,
          requestId: REQUEST_ID,
          projectId: TrimmedNonEmptyString.make(projectId),
          stepId: criterion.scopeStepIds[0],
          sourceThreadId: ThreadId.make(REQUEST_ID),
          title: TrimmedNonEmptyString.make("Skip the checkout check"),
          owner: OWNER,
          permittedActions: ["approve", "reject"],
          scopeStepIds: criterion.scopeStepIds,
          binding,
          supersedes: null,
        });
      if (kind === "excepted") {
        yield* decisions.decide({
          commandId: SteeringCommandId.make("cmd:approve-waiver"),
          decisionId: waiverId,
          actor: OWNER,
          action: "approve",
          seenBinding: binding,
          rationale: "Checked by hand",
          alternativesConsidered: [],
        });
        yield* verdicts.grantException({
          commandId: waive,
          requestId: REQUEST_ID,
          runId,
          criterionId: criterion.criterionId,
          actor: OWNER,
          decisionId: waiverId,
          headRevision: binding.headRevision,
          buildId: binding.build,
          rationale: "Checked by hand",
          alternativesConsidered: [],
        });
      }
      const decided = kind === "waiver" ? waiverId : decisionId;
      const decide = (rationale: string) =>
        rpc.decide(
          {
            commandId: SteeringCommandId.make("cmd:no-note"),
            decisionId: decided,
            action: kind === "reject" ? "reject" : "approve",
            seenBinding: binding,
            rationale,
            alternativesConsidered: [],
          },
          session,
        );
      const listed = yield* rpc.listDecisionsForRequest({ requestId: REQUEST_ID }, session);
      assert.strictEqual(
        listed.decisions.find((card) => card.decisionId === decided)?.approvalNoteOptional,
        kind === "passed" || kind === "reject" ? true : undefined,
      );
      if (kind === "passed") {
        // The run went back to a check, so even a fully passed build can't be approved without a note.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_interpreter_runs SET status='running'`;
        assert.strictEqual((yield* Effect.flip(decide("  "))).reason, "stale_binding");
        yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
      }
      if (kind !== "passed") {
        assert.strictEqual((yield* Effect.flip(decide("  "))).reason, "rationale_required");
        assert.strictEqual(
          (yield* decide("Checked by hand")).decision.rationale,
          "Checked by hand",
        );
        return;
      }
      const { decision } = yield* decide("  ");
      assert.strictEqual(decision.rationale, "Approved without a note");
      assert.strictEqual(decision.action, "approve");
      assert.strictEqual(decision.decidedBy, OWNER);
      assert.isNotNull(decision.decidedAt);
      assert.strictEqual(decision.headRevision, manifest.headSha);
      assert.strictEqual(decision.build, manifest.buildId);
      assert.isTrue((yield* decide("  ")).duplicate);
    }).pipe(Effect.provide(proofLayer)),
);

it.effect(
  "a caller's identical replay of its committed approval stays a duplicate after the build moves on",
  () =>
    Effect.gen(function* () {
      const { sql, decisions, decisionId, decide, rpc } = yield* verifiedRelease(OWNER);
      yield* waitingRun("review", decisionId);
      const opened = (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow);
      assert.strictEqual(opened.decidedBy, null);
      assert.strictEqual(opened.commandId, null);
      assert.isFalse((yield* decide).duplicate);
      yield* sql`UPDATE factory_candidate_jobs SET intent_revision = 1`;
      const replay = yield* decide;
      assert.isTrue(replay.duplicate);
      assert.strictEqual(replay.decision.action, "approve");
      // A card says who decided it and with which command, so a replaying client knows it was its own.
      assert.strictEqual(replay.decision.decidedBy, OWNER);
      assert.strictEqual(replay.decision.commandId, "cmd:release");
      // The same command id with anything else changed is never a duplicate.
      const changed = yield* Effect.flip(
        rpc.decide(
          {
            commandId: SteeringCommandId.make("cmd:release"),
            decisionId,
            action: "approve",
            seenBinding: replay.decision.headRevision
              ? {
                  intentRevision: replay.decision.intentRevision,
                  headRevision: replay.decision.headRevision,
                  build: replay.decision.build,
                }
              : { intentRevision: REV_0, headRevision: null, build: null },
            rationale: "Reviewed again",
            alternativesConsidered: [],
          },
          {
            subject: "user:owner",
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          },
        ),
      );
      assert.notStrictEqual(changed.reason, "not_found");
      assert.strictEqual(
        (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
        "closed",
      );
    }).pipe(Effect.provide(proofLayer)),
);

it.effect(
  "a replay needs current access and the same caller; another caller's reuse reveals no decision",
  () =>
    Effect.gen(function* () {
      const roleStore = makeFakeProjectRoleStore();
      const roles = Layer.succeed(ProjectRolePort, roleStore.service);
      const other = SteeringAuthorId.make("owner:other");
      const { sql, decisionId, decide, rpc, projectId } = yield* verifiedRelease(OWNER);
      roleStore.registerPrincipal({ subject: "user:owner", actorId: OWNER, displayName: "Owner" });
      roleStore.registerPrincipal({ subject: "user:other", actorId: other, displayName: "Other" });
      for (const actorId of [OWNER, other])
        yield* roleStore.service.setRole({
          projectId: ProjectId.make(projectId),
          actorId,
          role: "owner",
        });
      yield* roleStore.service.bindRequestProject(REQUEST_ID, ProjectId.make(projectId));
      // With project roles, a gate card without its own role takes the one pinned by its run.
      yield* sql`CREATE TABLE factory_interpreter_runs(
        run_id TEXT, project_id TEXT, current_node_id TEXT, pending_decision_id TEXT, status TEXT,
        definition_snapshot_json TEXT)`;
      yield* sql`INSERT INTO factory_interpreter_runs VALUES ('run:proof', ${projectId}, 'review',
        ${decisionId}, 'waiting_approval', ${JSON.stringify({
          nodes: [
            {
              nodeId: "review",
              kind: "approval_gate",
              approvalGate: { gateId: "release", requiredRole: "owner" },
            },
          ],
        })})`;
      const first = yield* decide.pipe(Effect.provide(roles));
      yield* sql`UPDATE factory_candidate_jobs SET intent_revision = 1`;

      // Another member sending the same command id learns nothing about the decision.
      const reused = yield* Effect.flip(
        rpc
          .decide(
            {
              commandId: SteeringCommandId.make("cmd:release"),
              decisionId,
              action: "approve",
              seenBinding: {
                intentRevision: first.decision.intentRevision,
                headRevision: first.decision.headRevision,
                build: first.decision.build,
              },
              rationale: "Reviewed",
              alternativesConsidered: [],
            },
            {
              subject: "user:other",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            },
          )
          .pipe(Effect.provide(roles)),
      );
      assert.notInclude(reused.message, String(OWNER));
      assert.notMatch(reused.message, /already|decided|duplicate/i);

      // The caller's own replay is a duplicate while it may still decide, and refused once it may not.
      assert.isTrue((yield* decide.pipe(Effect.provide(roles))).duplicate);
      yield* roleStore.service.revokeRole({ projectId: ProjectId.make(projectId), actorId: OWNER });
      const revoked = yield* Effect.flip(decide.pipe(Effect.provide(roles)));
      assert.strictEqual(revoked.reason, "not_permitted");
    }).pipe(Effect.provide(proofLayer)),
);

const featureApproval = (approval: FeatureApproval, asked: Array<string> = []) =>
  Layer.mock(FeatureApprovalGate)({
    approvalBlocker: ({ headSha }) => Effect.sync(() => (asked.push(headSha), approval)),
  });

it.effect.each([
  ["prerequisite_changed", "Ticket A, which this build depends on, changed after it was built."],
  ["prerequisite_unverified", "Ticket A, which this build depends on, is not verified"],
  ["superseded", "no longer the current run for its feature ticket"],
  ["integration_changed", "Ticket A changed after the feature's tickets were combined"],
  ["integration_unverified", "combined build failed its checks after ticket A"],
] as const)("a verified feature build is refused while %s", ([reason, message]) =>
  Effect.gen(function* () {
    const { decisions, decisionId, approve, manifest } = yield* verifiedRelease(OWNER);
    yield* waitingRun("review", decisionId);
    const asked: Array<string> = [];
    const refusal = yield* approve.pipe(
      Effect.provide(
        featureApproval(
          { inFeature: true, approvable: false, reason, ticketId: "A", detail: "" },
          asked,
        ),
      ),
    );
    assert.strictEqual(refusal.reason, "stale_binding");
    assert.include(refusal.message, message);
    assert.deepStrictEqual(asked, [manifest.headSha]);
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      "open",
    );
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["integration_unverified", "has not passed its checks"],
  ["integration_changed", "is not the feature's current combined build"],
] as const)(
  "the feature's own build, with no ticket at fault, is refused while %s",
  ([reason, message]) =>
    Effect.gen(function* () {
      const { approve } = yield* verifiedRelease(OWNER);
      const refusal = yield* approve.pipe(
        Effect.provide(
          featureApproval({
            inFeature: true,
            approvable: false,
            reason,
            ticketId: null,
            detail: "",
          }),
        ),
      );
      assert.strictEqual(refusal.reason, "stale_binding");
      assert.include(refusal.message, message);
      assert.notInclude(refusal.message, "null");
    }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["a feature child whose prerequisites hold", { inFeature: true, approvable: true }],
  ["an ordinary request", { inFeature: false }],
] as const)("a verified build of %s is approved as before", ([, approval]) =>
  Effect.gen(function* () {
    const { decisions, decisionId, decide } = yield* verifiedRelease(OWNER);
    yield* waitingRun("review", decisionId);
    yield* decide.pipe(Effect.provide(featureApproval(approval)));
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      "closed",
    );
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["a feature child is refused", FactoryRequestId.make("freq:proof"), "open"],
  ["an ordinary request is approved", REQUEST_ID, "closed"],
] as const)("without the feature gate, %s", ([, requestId, state]) =>
  Effect.gen(function* () {
    const { decisions, decisionId, decide } = yield* verifiedRelease(
      OWNER,
      Effect.void,
      "pm",
      "release",
      {},
      requestId,
    );
    yield* waitingRun("review", decisionId);
    const exit = yield* Effect.exit(decide);
    if (state === "open") {
      assert.isTrue(Exit.isFailure(exit));
      const refusal = yield* Effect.flip(decide);
      assert.strictEqual(refusal.reason, "stale_binding");
    } else assert.isTrue(Exit.isSuccess(exit));
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      state,
    );
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["live", "dispatched", "open"],
  ["retired", "superseded", "closed"],
] as const)("without the feature gate, a PM request whose feature is %s", ([, status, state]) =>
  Effect.gen(function* () {
    const { sql, decisions, decisionId, decide, projectId } = yield* verifiedRelease(OWNER);
    yield* runFactoryFeatureMigrations();
    yield* sql`
      INSERT INTO factory_feature_children (
        child_key, feature_id, project_id, ticket_id, revision, ordinal, request_id,
        workflow_name, ticket_digest, depends_on_json, content_json, status, run_id,
        created_at_ms, updated_at_ms, parent_request_id
      ) VALUES (
        'child-a', 'feat-1', ${projectId}, 'A', 1, 0, 'freq:child-a', 'intake',
        ${"0".repeat(64)}, '[]', '{}', ${status}, 'frun:a', 0, 0, ${REQUEST_ID}
      )
    `;
    yield* waitingRun("review", decisionId);
    if (state === "open") {
      const refusal = yield* Effect.flip(decide);
      assert.strictEqual(refusal.reason, "stale_binding");
      assert.strictEqual(
        refusal.message,
        "This build is part of a feature whose checks are not available here, so it cannot be approved yet.",
      );
    } else yield* decide;
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      state,
    );
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["missing", OWNER, true],
  ["corrupted", OWNER, true],
  ["readable only by its verifier", SteeringAuthorId.make("verifier-only"), false],
  ["failing to read for another reason", OWNER, false],
] as const)("an approval whose verified proof is now %s is refused", ([damage, reader, lost]) =>
  Effect.gen(function* () {
    const {
      sql,
      fs,
      config,
      decisions,
      ledger,
      artifacts,
      verdicts,
      candidate,
      criterion,
      proof,
      manifest,
      runId,
      stepId,
      decisionId,
      proofFor,
      rerun,
      approve,
    } = yield* verifiedRelease(reader);
    assert.deepStrictEqual(yield* proofFor(reader), []);
    assert.strictEqual((yield* Effect.flip(rerun("rerun:intact"))).reason, "not_blocked");
    const blob = `${config.stateDir}/factory/evidence/${PROOF_SHA256}`;
    if (damage === "missing") yield* fs.remove(blob);
    if (damage === "corrupted") yield* fs.writeFileString(blob, "tampered");
    // A directory in its place fails the read without saying the proof is gone.
    if (damage === "failing to read for another reason") {
      yield* fs.remove(blob).pipe(Effect.andThen(fs.makeDirectory(blob)));
      assert.deepStrictEqual(yield* proofFor(reader), [
        `artifact_unretrievable_or_invalid:${criterion.criterionId}:store`,
      ]);
    }

    const refusal = yield* approve;
    assert.strictEqual(refusal.reason, "stale_binding");
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      "open",
    );
    // Restored proof must make the build approvable again, so the job itself stays verified.
    const job = yield* ledger.getCandidateVerification(candidate.candidateId);
    assert.strictEqual(job?.status, "verified");
    if (!lost) {
      assert.notMatch(refusal.message, /missing or changed/);
      assert.strictEqual((yield* Effect.flip(rerun("rerun:proof"))).reason, "not_blocked");
      assert.strictEqual(
        (yield* ledger.getCandidateVerification(candidate.candidateId))?.status,
        "verified",
      );
      return;
    }
    assert.match(refusal.message, /proof for this build is missing or changed/i);
    assert.match(refusal.message, /verify the build again/i);
    assert.deepStrictEqual(yield* rerun("rerun:proof"), { status: "pending", replayed: false });
    const [archived] = yield* sql<{ status: string; detail: string | null }>`
      SELECT status, detail FROM factory_candidate_job_history
      WHERE rerun_command_id = 'rerun:proof'
    `;
    assert.strictEqual(archived?.status, "verified");
    assert.match(archived?.detail ?? "", /^proof lost: artifact_unretrievable_or_invalid:/);

    // The rerun's verdict replaces the proof; the superseded copy no longer counts either way.
    const recaptured = yield* artifacts.record({
      requestId: REQUEST_ID,
      runId,
      stepId,
      kind: "console_log",
      mimeType: "text/plain",
      binding: {
        ...proof.binding,
        toolCallId: TrimmedNonEmptyString.make("tool:checkout:rerun"),
        contentSha256: RECAPTURED_SHA256,
      },
      bytes: new TextEncoder().encode(RECAPTURED_TEXT),
    });
    yield* verdicts.submit({
      criterionId: criterion.criterionId,
      requestId: REQUEST_ID,
      runId,
      attemptId: ATTEMPT_1,
      intentRevision: REV_0,
      headRevision: manifest.headSha,
      buildId: manifest.buildId,
      pluginName: "factory.verifier.web",
      pluginVersion: "1.0.0",
      verdict: "pass",
      executed: true,
      expectedSummary: criterion.expectationText,
      observedSummary: "Checkout is visible",
      artifactIds: [recaptured.artifactId],
    });
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    // Approval and delivery both gate on this check, which reads only the current verdict's proof.
    assert.deepStrictEqual(yield* proofFor(reader), []);
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  "blocked job",
  "missing verification job",
  "unlinked proof blob",
  "stale build",
] as const)("a release on a run started outside PM chat is refused for a %s", (damage) =>
  Effect.gen(function* () {
    const { sql, fs, config, decisions, ledger, manifest, decisionId, approve } =
      yield* verifiedRelease(OWNER, Effect.void, "intake");
    yield* waitingRun("review", decisionId);
    if (damage === "blocked job") yield* sql`UPDATE factory_candidate_jobs SET status='blocked'`;
    if (damage === "missing verification job") yield* sql`DELETE FROM factory_candidate_jobs`;
    if (damage === "unlinked proof blob")
      yield* fs.remove(`${config.stateDir}/factory/evidence/${PROOF_SHA256}`);
    if (damage === "stale build")
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        ...manifest,
        buildId: "build-10",
        nowMs: 2,
      });
    const refusal = yield* approve;
    assert.strictEqual(refusal.reason, "stale_binding");
    if (damage === "missing verification job")
      assert.strictEqual(
        refusal.message,
        "This build has not been verified, so it cannot be approved. Verify it first.",
      );
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      "open",
    );
  }).pipe(Effect.provide(proofLayer)),
);

/** The waiting run a gate resumes, so an approval that slips through settles for real. */
const waitingRun = (node: string, decisionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS factory_interpreter_runs(
      run_id TEXT, project_id TEXT, current_node_id TEXT, pending_decision_id TEXT, status TEXT)`;
    yield* sql`INSERT INTO factory_interpreter_runs VALUES
      ('run:proof', 'proj:proof', ${node}, ${decisionId}, 'waiting_approval')`;
  }).pipe(Effect.orDie);

it.effect.each(
  (["approve_pr", "dec"] as const).flatMap((shape) =>
    (
      [
        "verified",
        "blocked job",
        "missing verification job",
        "unlinked proof blob",
        "stale build",
      ] as const
    ).map((damage) => [shape, damage] as const),
  ),
)("a %s card that binds a build approves only a verified build (%s)", ([shape, damage]) =>
  Effect.gen(function* () {
    const { sql, fs, config, decisions, ledger, manifest, decisionId, decide, approve } =
      yield* verifiedRelease(OWNER, Effect.void, "intake", shape);
    if (shape === "approve_pr") yield* waitingRun("approve_pr", decisionId);
    if (damage === "blocked job") yield* sql`UPDATE factory_candidate_jobs SET status='blocked'`;
    if (damage === "missing verification job") yield* sql`DELETE FROM factory_candidate_jobs`;
    if (damage === "unlinked proof blob")
      yield* fs.remove(`${config.stateDir}/factory/evidence/${PROOF_SHA256}`);
    if (damage === "stale build")
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        ...manifest,
        buildId: "build-10",
        nowMs: 2,
      });
    const state = () =>
      decisions
        .getDecisionView(decisionId)
        .pipe(Effect.map((view) => Option.getOrThrow(view).state));
    if (damage === "verified") {
      yield* decide;
      assert.strictEqual(yield* state(), "closed");
      return;
    }
    const refusal = yield* approve;
    assert.strictEqual(refusal.reason, "stale_binding");
    if (damage === "blocked job" || damage === "missing verification job")
      assert.strictEqual(
        refusal.message,
        "This build has not been verified, so it cannot be approved. Verify it first.",
      );
    assert.strictEqual(yield* state(), "open");
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each(
  (["release", "approve_pr", "dec"] as const).flatMap((shape) =>
    (["head", "build"] as const).map((field) => [shape, field] as const),
  ),
)(
  "a %s card bound to another %s than the verified build is refused on that alone",
  ([shape, field]) =>
    Effect.gen(function* () {
      const { decisions, decisionId, approve } = yield* verifiedRelease(
        OWNER,
        Effect.void,
        "pm",
        shape,
        field === "head" ? { headRevision: "d".repeat(40) } : { build: "build-8" },
      );
      if (shape !== "dec") yield* waitingRun(shape === "release" ? "review" : shape, decisionId);
      const refusal = yield* approve;
      assert.strictEqual(refusal.reason, "stale_binding");
      assert.strictEqual(
        (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
        "open",
      );
    }).pipe(Effect.provide(proofLayer)),
);

it.effect("without the build record, gate and build-bound approvals fail closed", () =>
  Effect.gen(function* () {
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    const rpc = yield* DecisionRpc.DecisionRpc;
    const session = {
      subject: "user:owner",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    };
    const unbound = { intentRevision: REV_0, headRevision: null, build: null };
    const bound = {
      intentRevision: REV_0,
      headRevision: TrimmedNonEmptyString.make("b".repeat(40)),
      build: TrimmedNonEmptyString.make("build-9"),
    };
    const openCard = (id: string, binding: typeof unbound | typeof bound) =>
      decisions.open({
        decisionId: SteeringDecisionId.make(id),
        requestId: REQUEST_ID,
        projectId: TrimmedNonEmptyString.make("proj:demo"),
        stepId: STEP_A,
        sourceThreadId: ThreadId.make("thread:demo"),
        title: TrimmedNonEmptyString.make("Approve"),
        owner: OWNER,
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_A],
        binding,
        supersedes: null,
      });
    let commands = 0;
    const viaRpc = (id: string, binding: typeof unbound | typeof bound) =>
      rpc.decide(
        {
          commandId: SteeringCommandId.make(`cmd:ledgerless:${++commands}`),
          decisionId: SteeringDecisionId.make(id),
          action: "approve",
          seenBinding: binding,
          rationale: "Reviewed",
          alternativesConsidered: [],
        },
        session,
      );
    // Settled directly, so only the view decides whether the approval still applies.
    const settled = (id: string, binding: typeof unbound | typeof bound) =>
      openCard(id, binding).pipe(
        Effect.andThen(
          decisions.decide({
            commandId: SteeringCommandId.make(`cmd:ledgerless:${++commands}`),
            decisionId: SteeringDecisionId.make(id),
            actor: OWNER,
            action: "approve",
            seenBinding: binding,
            rationale: "Reviewed",
            alternativesConsidered: [],
          }),
        ),
        Effect.andThen(decisions.getDecisionView(SteeringDecisionId.make(id))),
        Effect.map((view) => Option.getOrThrow(view).approvalValid),
      );

    yield* openCard("gate:run:x:plan:gate.accept_plan", unbound);
    const gate = yield* Effect.flip(viaRpc("gate:run:x:plan:gate.accept_plan", unbound));
    assert.strictEqual(gate.reason, "stale_binding");
    assert.strictEqual(
      gate.message,
      "The build record is unavailable, so this approval cannot be checked against the current build. Try again.",
    );
    yield* openCard("dec:scope", unbound);
    assert.strictEqual((yield* viaRpc("dec:scope", unbound)).decision.state, "closed");

    assert.isFalse(yield* settled("gate:run:x:review:gate.ok", unbound));
    assert.isFalse(yield* settled("dec:built", bound));
    assert.isTrue(yield* settled("dec:free", unbound));
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  [
    "its verification was for an older request revision",
    "This build was verified for an earlier version of the request, so it cannot be approved. Verify it again.",
  ],
  [
    "the request has moved to a newer revision",
    "The request changed after this build was made, so it cannot be approved. Review the current request.",
  ],
] as const)("a verified build is refused when %s", ([damage, message]) =>
  Effect.gen(function* () {
    const { sql, decisions, decisionId, approve } = yield* verifiedRelease(OWNER);
    yield* waitingRun("review", decisionId);
    if (damage.startsWith("its verification"))
      yield* sql`UPDATE factory_candidate_jobs SET intent_revision = 1`;
    else yield* sql`UPDATE factory_requests SET intent_revision = 1`;
    const refusal = yield* approve;
    assert.strictEqual(refusal.reason, "stale_binding");
    assert.strictEqual(refusal.message, message);
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      "open",
    );
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["plan gate", "before any build", "closed", "gate:run:proof:plan:gate.accept_plan", "plan"],
  ["plan gate", "after a build", "open", "gate:run:proof:plan:gate.accept_plan", "plan"],
  [
    "approve_pr gate",
    "after a build",
    "open",
    "gate:run:proof:approve_pr:gate.approve_pr",
    "approve_pr",
  ],
  ["dec card", "before any build", "closed", "dec:proof-scope", "scope"],
  ["dec card", "after a build", "closed", "dec:proof-scope", "scope"],
] as const)("a %s that binds no build, approved %s, is left %s", ([, when, state, id, node]) =>
  Effect.gen(function* () {
    const { sql, decisions, ledger, manifest, rpc, projectId } = yield* verifiedRelease(
      OWNER,
      Effect.void,
      "intake",
    );
    yield* sql`UPDATE factory_candidate_jobs SET status='blocked'`;
    // Manifests cannot be deleted, so "before any build" hides the request's correlation.
    const correlated = (requestId: string) =>
      sql`UPDATE factory_execution_correlations SET request_id = ${requestId}`;
    if (when === "before any build") yield* correlated("req:unbuilt");
    const decisionId = SteeringDecisionId.make(id);
    const stepId = FactoryStepId.make(`step:${node}`);
    if (id.startsWith("gate:")) yield* waitingRun(node, decisionId);
    const binding = { intentRevision: REV_0, headRevision: null, build: null };
    yield* decisions.open({
      decisionId,
      requestId: REQUEST_ID,
      projectId: TrimmedNonEmptyString.make(projectId),
      stepId,
      sourceThreadId: ThreadId.make("thread:run:proof"),
      title: TrimmedNonEmptyString.make("Approve"),
      owner: OWNER,
      permittedActions: ["approve", "reject"],
      scopeStepIds: [stepId],
      binding,
      supersedes: null,
    });
    const decided = yield* rpc
      .decide(
        {
          commandId: SteeringCommandId.make("cmd:unbound"),
          decisionId,
          action: "approve",
          seenBinding: binding,
          rationale: "Looks right",
          alternativesConsidered: [],
        },
        {
          subject: "user:owner",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        },
      )
      .pipe(Effect.result);
    const view = () => decisions.getDecisionView(decisionId).pipe(Effect.map(Option.getOrThrow));
    assert.strictEqual((yield* view()).state, state);
    if (state === "open") {
      // A gate opened before the build would only be called stale when the run resumes.
      assert.strictEqual(decided._tag, "Failure");
      if (decided._tag === "Failure") {
        assert.strictEqual(decided.failure.reason, "stale_binding");
        assert.match(decided.failure.message, /opened before the current build/);
      }
      return;
    }
    assert.isTrue((yield* view()).approvalValid);
    yield* correlated(REQUEST_ID);
    yield* ledger.recordCandidateManifest({
      baselineFindings: [],
      ...manifest,
      headSha: "e".repeat(40),
      buildId: "build-10",
      nowMs: 2,
    });
    // The run's gate check compares a gate's approval with the latest build; the record agrees.
    assert.strictEqual((yield* view()).approvalValid, !id.startsWith("gate:"));
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each(["approve_pr", "dec"] as const)(
  "an approved %s card reads as no longer applying once a newer build exists",
  (shape) =>
    Effect.gen(function* () {
      const { decisions, ledger, manifest, decisionId, decide } = yield* verifiedRelease(
        OWNER,
        Effect.void,
        "intake",
        shape,
      );
      if (shape === "approve_pr") yield* waitingRun("approve_pr", decisionId);
      yield* decide;
      const view = () => decisions.getDecisionView(decisionId).pipe(Effect.map(Option.getOrThrow));
      assert.isTrue((yield* view()).approvalValid);
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        ...manifest,
        headSha: "e".repeat(40),
        buildId: "build-10",
        nowMs: 2,
      });
      assert.strictEqual((yield* view()).state, "closed");
      assert.isFalse((yield* view()).approvalValid);
    }).pipe(Effect.provide(proofLayer)),
);

it.effect.each(["ticked", "already judged"] as const)(
  "refuses an earlier approval step of a website a person judges until it is %s",
  (kind) => {
    const roles = makeFakeProjectRoleStore();
    roles.registerPrincipal({ subject: "user:owner", actorId: OWNER, displayName: "Owner" });
    return Effect.gen(function* () {
      const { sql, rpc, decisions, candidate, criterion, manifest, decisionId, projectId } =
        yield* verifiedRelease(OWNER, Effect.void, "pm", "approve_pr", {
          expectation: lookSentence + "The order button is green",
        });
      yield* roles.service.setRole({
        projectId: ProjectId.make(projectId),
        actorId: OWNER,
        role: "owner",
      });
      yield* roles.service.bindRequestProject(REQUEST_ID, ProjectId.make(projectId));
      yield* sql`CREATE TABLE factory_interpreter_runs(
        run_id TEXT, project_id TEXT, current_node_id TEXT, pending_decision_id TEXT, status TEXT,
        definition_snapshot_json TEXT)`;
      yield* sql`INSERT INTO factory_interpreter_runs VALUES ('run:proof', ${projectId}, 'approve_pr',
        ${decisionId}, 'waiting_approval',
        ${JSON.stringify({
          nodes: [
            {
              nodeId: "approve_pr",
              kind: "approval_gate",
              approvalGate: { gateId: "gate.approve_pr", requiredRole: "owner" },
            },
          ],
        })})`;
      yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
      const { candidateId } = candidate;
      const criterionIds = [String(criterion.criterionId)];
      const approve = (projectJudgment?: { candidateId: string; criterionIds: string[] }) =>
        rpc.decide(
          {
            commandId: SteeringCommandId.make("cmd:earlier-look"),
            decisionId,
            action: "approve",
            seenBinding: {
              intentRevision: REV_0,
              headRevision: TrimmedNonEmptyString.make(manifest.headSha),
              build: TrimmedNonEmptyString.make(manifest.buildId),
            },
            ...(projectJudgment ? { projectJudgment } : {}),
            rationale: "Looks right",
            alternativesConsidered: [],
          },
          {
            subject: "user:owner",
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          },
        );
      const judge = (build: string) =>
        sql`INSERT INTO factory_project_judgments(decision_id,candidate_id,actor,at_ms,criteria)
          VALUES('gate:release',${build},${OWNER},1,${JSON.stringify(criterionIds)})`;
      for (const tick of [
        undefined,
        { candidateId, criterionIds: [] },
        { candidateId: "another-build", criterionIds },
      ]) {
        const refused = yield* Effect.flip(approve(tick));
        assert.include(refused.message, "A person has to look at this build first.");
      }
      assert.strictEqual(
        Option.getOrThrow(yield* decisions.getDecisionView(decisionId)).state,
        "open",
      );
      if (kind === "already judged") yield* judge(candidateId);
      const { decision } = yield* approve(
        kind === "ticked" ? { candidateId, criterionIds } : undefined,
      );
      assert.strictEqual(decision.action, "approve");
      // Only the release records the judgment, so this step alone never lets the build be delivered.
      assert.lengthOf(
        yield* sql`SELECT * FROM factory_project_judgments WHERE decision_id=${decisionId}`,
        0,
      );
    }).pipe(
      Effect.provide(
        proofLayer.pipe(Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service))),
      ),
    );
  },
);

/** A verified website build whose settings are recorded, so its check is compared with the starting version. */
const comparedRelease = (shape: "release" | "approve_pr" | "dec" = "release") =>
  Effect.gen(function* () {
    const release = yield* verifiedRelease(
      OWNER,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFactoryPluginMigrations();
        yield* sql`INSERT INTO factory_plugins (
            name, version, kind, capabilities_json, secret_names_json, config_schema_json, registered_at_ms
          ) VALUES ('factory.verifier.web', '1', 'verifier', '[]', '[]', '{}', 0)`;
        yield* bindVerifier("web", "committed", 1, 0);
      }).pipe(Effect.orDie),
      shape === "release" ? "pm" : "intake",
      shape,
    );
    const { sql, rpc, candidate, criterion, manifest, decisionId, proof, runId } = release;
    const passAgain = release.verdicts.submit({
      criterionId: criterion.criterionId,
      requestId: REQUEST_ID,
      runId,
      attemptId: ATTEMPT_1,
      intentRevision: REV_0,
      headRevision: manifest.headSha,
      buildId: manifest.buildId,
      pluginName: "factory.verifier.web",
      pluginVersion: "1.0.0",
      verdict: "pass",
      executed: true,
      expectedSummary: criterion.expectationText,
      observedSummary: "Checkout is visible",
      artifactIds: [proof.artifactId],
    });
    if (shape !== "dec")
      yield* waitingRun(shape === "release" ? "review" : "approve_pr", decisionId);
    const { candidateId } = candidate;
    const compared = (state: string, verdict?: string) =>
      sql`INSERT OR REPLACE INTO factory_check_comparisons(candidate_id,criterion_id,verdict_id,preset,state,reason)
        SELECT p.candidate_id,v.criterion_id,COALESCE(${verdict ?? null},v.verdict_id),p.digest,${state},
          CASE WHEN ${state}='not_compared' THEN 'build' END
        FROM factory_candidate_verifier_presets p,factory_evidence_verdicts v
        WHERE p.candidate_id=${candidateId} AND v.generation=(SELECT MAX(generation) FROM factory_evidence_verdicts)`;
    const ticked = { candidateId, criterionIds: [String(criterion.criterionId)] };
    const approve = (projectJudgment?: typeof ticked, card = decisionId) =>
      rpc.decide(
        {
          commandId: SteeringCommandId.make(
            card === decisionId ? "cmd:compared" : "cmd:compared-again",
          ),
          decisionId: card,
          action: "approve",
          seenBinding: {
            intentRevision: REV_0,
            headRevision: TrimmedNonEmptyString.make(manifest.headSha),
            build: TrimmedNonEmptyString.make(manifest.buildId),
          },
          ...(projectJudgment ? { projectJudgment } : {}),
          rationale: "",
          alternativesConsidered: [],
        },
        {
          subject: "user:owner",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        },
      );
    const change = Effect.map(shownChanges(sql, [candidateId]), (builds) =>
      builds.get(candidateId),
    );
    return { ...release, compared, ticked, approve, change, passAgain };
  });

const ALREADY_TRUE = "The check passed, but this was already true before the build.";
const STILL_COMPARING =
  "The check passed. Factory is still checking whether this was already true before the build. Wait a few minutes";

it.effect.each(
  (["release", "approve_pr", "dec"] as const).flatMap((shape) =>
    (
      [
        ["not true before", "not_already_true", 0, null],
        ["already true before", "already_true", 0, ALREADY_TRUE],
        ["already true before, long ago", "already_true", COMPARISON_LIMIT_MS, ALREADY_TRUE],
        ["not compared yet", null, COMPARISON_LIMIT_MS - 1, STILL_COMPARING],
        ["still comparing", "comparing", COMPARISON_LIMIT_MS - 1, STILL_COMPARING],
        ["never compared in time", null, COMPARISON_LIMIT_MS, null],
        ["not finished in time", "comparing", COMPARISON_LIMIT_MS, null],
        ["impossible to compare", "not_compared", 0, null],
      ] as const
    ).map((row) => [shape, ...row] as const),
  ),
)("a %s card approves a check that was %s", ([shape, , state, waitedMs, refusal]) =>
  Effect.gen(function* () {
    const { sql, compared, approve, ticked, change, decisions, decisionId } =
      yield* comparedRelease(shape);
    if (state) yield* compared(state);
    yield* TestClock.adjust(waitedMs);
    if (refusal === null) {
      assert.isUndefined((yield* change)?.unproven);
      assert.strictEqual((yield* approve()).decision.action, "approve");
      assert.isEmpty(yield* sql`SELECT * FROM factory_project_judgments`);
      return;
    }
    for (const tick of [
      undefined,
      { ...ticked, candidateId: "another-build" },
      { ...ticked, criterionIds: [] },
      { ...ticked, criterionIds: ["another-check"] },
    ]) {
      const refused = yield* Effect.flip(approve(tick));
      assert.strictEqual(refused.reason, "stale_binding");
      assert.include(refused.message, refusal);
      // Phones and older apps show only this sentence, so it names what the person can do.
      assert.include(refused.message, "in the web app");
    }
    assert.strictEqual(
      Option.getOrThrow(yield* decisions.getDecisionView(decisionId)).state,
      "open",
    );
    assert.isUndefined((yield* change)?.unproven?.judgedBy);
    assert.strictEqual((yield* approve(ticked)).decision.action, "approve");
    assert.strictEqual((yield* change)?.unproven?.judgedBy, OWNER);
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  ["already_true", "not_already_true"],
  ["not_already_true", "already_true"],
] as const)(
  "a build checked again after a comparison said %s waits for the new one",
  ([before, after]) =>
    Effect.gen(function* () {
      const { compared, approve, ticked, change, passAgain } = yield* comparedRelease();
      yield* compared(before);
      yield* TestClock.adjust(COMPARISON_LIMIT_MS);
      yield* passAgain;
      // The old result belongs to the old check, and the time starts again with the new one.
      assert.isFalse((yield* change)?.unproven?.checks[0]?.alreadyTrue);
      assert.include((yield* Effect.flip(approve())).message, STILL_COMPARING);
      yield* compared(after);
      if (after === "already_true")
        assert.include((yield* Effect.flip(approve())).message, ALREADY_TRUE);
      // A tick made while it was still needed is accepted either way.
      yield* approve(ticked);
      assert.strictEqual(
        (yield* change)?.unproven?.judgedBy,
        after === "already_true" ? OWNER : undefined,
      );
    }).pipe(Effect.provide(proofLayer)),
);

it.effect("a tick counts only for the pass of the check it was given for", () =>
  Effect.gen(function* () {
    const { compared, approve, ticked, change, passAgain, decisions, manifest, stepId } =
      yield* comparedRelease("dec");
    yield* compared("already_true");
    yield* approve(ticked);
    assert.strictEqual((yield* change)?.unproven?.judgedBy, OWNER);
    yield* TestClock.adjust(1);
    yield* passAgain;
    yield* compared("already_true");
    assert.lengthOf((yield* change)?.unproven?.checks ?? [], 1);
    assert.isUndefined((yield* change)?.unproven?.judgedBy);

    const again = SteeringDecisionId.make("dec:proof-review-again");
    yield* decisions.open({
      decisionId: again,
      requestId: REQUEST_ID,
      projectId: TrimmedNonEmptyString.make(manifest.projectId),
      stepId,
      sourceThreadId: ThreadId.make(REQUEST_ID),
      title: TrimmedNonEmptyString.make("Approve build"),
      owner: OWNER,
      permittedActions: ["approve", "reject"],
      scopeStepIds: [stepId],
      binding: {
        intentRevision: REV_0,
        headRevision: TrimmedNonEmptyString.make(manifest.headSha),
        build: TrimmedNonEmptyString.make(manifest.buildId),
      },
      supersedes: null,
    });
    assert.include((yield* Effect.flip(approve(undefined, again))).message, ALREADY_TRUE);
    yield* approve(ticked, again);
    assert.strictEqual((yield* change)?.unproven?.judgedBy, OWNER);
  }).pipe(Effect.provide(proofLayer)),
);

it.effect("an approval already given stays valid when a later comparison finds no change", () =>
  Effect.gen(function* () {
    const { compared, approve, decisions, decisionId } = yield* comparedRelease();
    yield* compared("not_already_true");
    yield* approve();
    yield* compared("already_true");
    assert.isTrue(Option.getOrThrow(yield* decisions.getDecisionView(decisionId)).approvalValid);
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  "bug fix",
  "bug fix without proof, checked again as an ordinary change",
  "waived check",
  "project commands",
  "ticket of a feature",
  "ticket sentence on a combined build",
  "whole-feature sentence",
] as const)("only checks that must show the change need a tick (%s)", (kind) =>
  Effect.gen(function* () {
    const { sql, compared, change, candidate } = yield* comparedRelease();
    yield* compared("already_true");
    assert.isDefined((yield* change)?.unproven);
    yield* runFactoryFeatureMigrations();
    if (kind.startsWith("bug fix")) {
      const proven = kind === "bug fix";
      yield* runBugfixProofMigrations();
      yield* sql`INSERT INTO factory_bugfix_proofs VALUES(${candidate.candidateId},'proj:proof',${REQUEST_ID},
        'run:proof',${ATTEMPT_1},'a',${candidate.headSha},${proven ? "proven" : "unproven"},
        ${proven ? null : "base_did_not_run"},'','[]','[]','{"testFiles":[]}',0)`;
    }
    if (kind === "waived check")
      yield* sql`UPDATE factory_evidence_verdicts SET verdict='exception'`;
    if (kind === "project commands")
      yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
    if (kind === "ticket of a feature")
      yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
          request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,parent_request_id,created_at_ms,updated_at_ms)
        VALUES('child','feature','proj:proof','one',1,0,${REQUEST_ID},'w',${"a".repeat(64)},'[]','{}','planned','parent',0,0)`;
    if (kind.endsWith("combined build") || kind.startsWith("whole"))
      yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected)
        VALUES('feature','proj:proof',${REQUEST_ID},'[]','combined','base',1)`;
    if (kind === "whole-feature sentence")
      yield* sql`UPDATE factory_evidence_criteria SET scope_step_ids_json='["whole-feature"]'`;
    if (kind === "whole-feature sentence" || kind.startsWith("bug fix without"))
      assert.isDefined((yield* change)?.unproven);
    else assert.isUndefined((yield* change)?.unproven);
  }).pipe(Effect.provide(proofLayer)),
);

const bindVerifier = (platform: "web" | "ios", preset: string, enabled: 0 | 1, atMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO factory_plugin_project_bindings (
        project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
      ) VALUES (
        'proj:proof', ${`factory.verifier.${platform}`}, ${enabled},
        json_object('platform', ${platform}, 'preset', ${preset}), '{}', ${atMs}
      )
      ON CONFLICT (project_id, plugin_name) DO UPDATE SET
        enabled = excluded.enabled, config_json = excluded.config_json,
        updated_at_ms = excluded.updated_at_ms
    `;
  }).pipe(Effect.orDie);

it.effect.each([
  ["edited", "owner-edit", 1, true],
  ["turned off", "committed", 0, true],
  ["saved again unchanged", "committed", 1, false],
] as const)("an approval after the web verifier settings were %s", ([, preset, enabled, changed]) =>
  Effect.gen(function* () {
    const { decisions, ledger, candidate, decisionId, approve } = yield* verifiedRelease(
      OWNER,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFactoryPluginMigrations();
        yield* sql`
            INSERT INTO factory_plugins (
              name, version, kind, capabilities_json, secret_names_json, config_schema_json,
              registered_at_ms
            ) VALUES
              ('factory.verifier.web', '1', 'verifier', '[]', '[]', '{}', 0),
              ('factory.verifier.ios', '1', 'verifier', '[]', '[]', '{}', 0)
          `;
        yield* bindVerifier("web", "committed", 1, 1000);
        yield* bindVerifier("ios", "committed", 1, 1000);
      }).pipe(Effect.orDie),
    );
    yield* bindVerifier("web", preset, enabled, 2000);
    // The build has only web criteria, so an iOS edit never asks for verifying it again.
    yield* bindVerifier("ios", "owner-edit", 1, 2000);
    const refusal = yield* approve;
    if (!changed) {
      assert.notMatch(refusal.message, /settings changed/i);
      return;
    }
    assert.strictEqual(refusal.reason, "stale_binding");
    assert.strictEqual(
      refusal.message,
      "Verifier settings changed since this build was verified. Verify the build again before approving.",
    );
    assert.strictEqual(
      (yield* decisions.getDecisionView(decisionId)).pipe(Option.getOrThrow).state,
      "open",
    );
    assert.strictEqual(
      (yield* ledger.getCandidateVerification(candidate.candidateId))?.status,
      "verified",
    );
  }).pipe(Effect.provide(proofLayer)),
);

it.effect.each([
  [
    "at the repository root",
    "ios/build/App.app",
    "iOS was not checked: the iOS app is built from the repository root, so every change counts as touching it, and the request has no iOS checks. Add an iOS acceptance criterion, then verify again.",
  ],
  [
    "whose folder's case differs from the commit",
    "Apps/Mobile/ios/build/App.app",
    "iOS was not checked: the iOS app's folder Apps/Mobile/ was not found at this build's commit, so every change counts as touching it, and the request has no iOS checks. Fix the build path in iOS verification settings, or add an iOS acceptance criterion, then verify again.",
  ],
  ["in another monorepo app", "apps/mobile/ios/build/App.app", null],
] as const)("a verified web-only build with an iOS app %s", ([, appPath, refused]) =>
  Effect.gen(function* () {
    const workspacePath = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-approval-"))),
      (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
    );
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd: workspacePath, encoding: "utf8" });
    NodeFS.mkdirSync(NodePath.join(workspacePath, "apps/mobile/ios"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workspacePath, "apps/mobile/ios/a"), "a\n");
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "head");
    const candidate = { workspacePath, headSha: git("rev-parse", "HEAD").trim() };
    const { decide, approve, decisionId } = yield* verifiedRelease(
      OWNER,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFactoryPluginMigrations();
        yield* sql`
            INSERT INTO factory_plugins (
              name, version, kind, capabilities_json, secret_names_json, config_schema_json,
              registered_at_ms
            ) VALUES ('factory.verifier.ios', '1', 'verifier', '[]', '[]', '{}', 0)
          `;
        yield* sql`
            INSERT INTO factory_plugin_project_bindings (
              project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
            ) VALUES (
              'proj:proof', 'factory.verifier.ios', 1,
              json_object('platform', 'ios', 'appPath', ${appPath}), '{}', 0
            )
          `;
      }).pipe(Effect.orDie),
      "pm",
      "release",
      { candidate },
    );
    yield* waitingRun("review", decisionId);
    if (refused === null) {
      yield* decide.pipe(Effect.provide(featureApproval({ inFeature: false })));
      return;
    }
    const refusal = yield* approve.pipe(Effect.provide(featureApproval({ inFeature: false })));
    assert.strictEqual(refusal.reason, "stale_binding");
    assert.strictEqual(refusal.message, refused);
  }).pipe(Effect.provide(proofLayer)),
);

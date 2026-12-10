import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  SteeringCommandId,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import * as SteeringDecisions from "../../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../../steering/testing/FakeSteeringCoordinator.ts";
import * as DecisionRpc from "./DecisionRpc.ts";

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
      const binding = {
        intentRevision: REV_0,
        headRevision: TrimmedNonEmptyString.make("abc123"),
        build: TrimmedNonEmptyString.make("build-9"),
      };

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
            rationale: "Agent attempt",
            alternativesConsidered: [],
          },
          mcpSession,
        ),
      );
      assert.strictEqual(denied.reason, "not_permitted");

      // Owner session settles with rationale & alternatives.
      const settled = yield* rpc.decide(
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
      assert.isFalse(settled.duplicate);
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
    }).pipe(Effect.provide(testLayer)),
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
      const binding = {
        intentRevision: REV_0,
        headRevision: TrimmedNonEmptyString.make("abc123"),
        build: TrimmedNonEmptyString.make("build-9"),
      };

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
    }).pipe(Effect.provide(layer));
  },
);

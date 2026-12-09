import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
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

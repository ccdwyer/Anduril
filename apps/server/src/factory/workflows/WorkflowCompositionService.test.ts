import { assert, describe, it } from "@effect/vitest";
import {
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  WorkerId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import {
  makeFakeLeaseStore,
  makeFakeProjectRoleStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../c1/fakes/FakeC1Ports.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { SchedulerPort } from "../c1/ports/SchedulerPort.ts";
import { makeFakeWorkflowStarter } from "../c2/fakes/FakeC2Ports.ts";
import type { C2RpcSession } from "../c2/ports/C2Gateways.ts";
import { WorkflowCompositionPort } from "../c2/ports/WorkflowCompositionPort.ts";
import { WorkflowStarterPort } from "../c2/ports/WorkflowStarterPort.ts";
import {
  PILOT_WORKFLOW_DEFINITIONS,
  PILOT_WORKFLOW_SUMMARIES,
  getPilotWorkflowDefinition,
} from "./PilotWorkflows.ts";
import { runWorkflowCompositionMigrations } from "./WorkflowCompositionMigrations.ts";
import * as WorkflowCompositionService from "./WorkflowCompositionService.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const ALICE_SESSION: C2RpcSession = {
  subject: "pm:alice",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const BOB_SESSION: C2RpcSession = {
  subject: "pm:bob",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const MCP_SESSION: C2RpcSession = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: ["orchestration:read"],
};

const makeEnv = () => {
  const registry = makeFakeWorkerRegistry();
  const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
  const scheduler = makeFakeScheduler({ workerRegistry: registry });
  const fakeStarter = makeFakeWorkflowStarter();
  const roles = makeFakeProjectRoleStore();

  const layer = WorkflowCompositionService.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(WorkflowStarterPort, WorkflowStarterPort.of(fakeStarter.service)),
    ),
    Layer.provideMerge(Layer.succeed(SchedulerPort, SchedulerPort.of(scheduler.service))),
    Layer.provideMerge(Layer.succeed(LeasePort, LeasePort.of(leaseStore.service))),
    Layer.provideMerge(Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service))),
    Layer.provideMerge(Layer.effectDiscard(runWorkflowCompositionMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  return { registry, leaseStore, scheduler, fakeStarter, roles, layer };
};

describe("WorkflowCompositionService & WorkflowCompositionRpc", () => {
  it.effect(
    "builds composition trees across Call and Send Task, enforces cascade cancellation policies, lists 3 pilot workflows, and enforces project ACLs",
    () => {
      const env = makeEnv();
      env.fakeStarter.registerChildWorkflow("factory.validation.verify-preview", 1, () => ({
        verdict: "pass",
      }));

      return Effect.gen(function* () {
        // Seed multi-PM roles: Alice owns project-alpha, Bob owns project-beta.
        env.roles.registerPrincipal({
          subject: "pm:alice",
          actorId: SteeringAuthorId.make("pm:alice"),
          displayName: "Alice",
        });
        env.roles.registerPrincipal({
          subject: "pm:bob",
          actorId: SteeringAuthorId.make("pm:bob"),
          displayName: "Bob",
        });
        yield* env.roles.service.setRole({
          actorId: SteeringAuthorId.make("pm:alice"),
          displayName: TrimmedNonEmptyString.make("Alice"),
          projectId: PROJECT_ALPHA,
          role: "pm",
        });
        yield* env.roles.service.setRole({
          actorId: SteeringAuthorId.make("pm:bob"),
          displayName: TrimmedNonEmptyString.make("Bob"),
          projectId: PROJECT_BETA,
          role: "pm",
        });

        yield* env.registry.service.enroll({
          workerId: WorkerId.make("mac-01"),
          hostName: TrimmedNonEmptyString.make("mac-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: NonNegativeInt.make(1),
          headlessSlotsTotal: NonNegativeInt.make(1),
        });

        const port = yield* WorkflowCompositionPort;
        const rpc = yield* WorkflowCompositionService.WorkflowCompositionRpc;
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;

        // 1. Pilot workflows (3 frozen Milestone D handoff definitions).
        const pilotRes = yield* rpc.listPilotWorkflows({}, ALICE_SESSION);
        assert.strictEqual(pilotRes.workflows.length, 3);
        assert.strictEqual(PILOT_WORKFLOW_DEFINITIONS.length, 3);
        assert.strictEqual(PILOT_WORKFLOW_SUMMARIES.length, 3);
        assert.isDefined(WorkflowCompositionService.layerWorkflowCompositionPort);
        assert.isDefined(WorkflowCompositionService.layerWorkflowCompositionRpc);
        assert.isDefined(getPilotWorkflowDefinition("feature-verified-preview", 1));
        assert.isDefined(getPilotWorkflowDefinition("incident-triage-verify", 1));
        assert.isDefined(getPilotWorkflowDefinition("timeout-cancel-recovery", 1));
        assert.strictEqual(WorkflowCompositionService.workflowEdgeIdOf("edge:check"), "edge:check");

        // 2. Compose parent -> child Call + independent Send Task + cancel_with_parent Send Task.
        const rootRunId = FactoryRunId.make("run:root-feature");
        const parentSlot = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:root-feature"),
          runId: rootRunId,
          stepId: FactoryStepId.make("step:impl"),
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(parentSlot._tag, "Assigned");
        if (parentSlot._tag !== "Assigned") return;

        const callResult = yield* port.callChild({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:validate-preview"),
          projectId: PROJECT_ALPHA,
          child: {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
          input: { target: "preview" },
          timeoutMs: PositiveInt.make(10_000),
          slotHandoff: "transfer_to_child",
          slotId: parentSlot.slot.slotId,
        });
        assert.isTrue(callResult.slotTransferred);
        assert.strictEqual(callResult.status, "completed");

        const independentTask = yield* port.sendTask({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:publish-release-notes"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:root-feature"),
          dedupKey: TrimmedNonEmptyString.make("inst/project-alpha/manual/feat-1/notes/manual"),
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
          input: { notes: "Ready" },
          budget: { maxTurns: PositiveInt.make(8), maxDurationMs: PositiveInt.make(60_000) },
          cancellationPolicy: "independent",
        });

        const cascadingTask = yield* port.sendTask({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:diagnostics-sidecar"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:root-feature"),
          dedupKey: TrimmedNonEmptyString.make("inst/project-alpha/manual/feat-1/diag/manual"),
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.telemetry.capture-diagnostics"),
            version: PositiveInt.make(1),
          },
          input: {},
          budget: { maxTurns: PositiveInt.make(4) },
          cancellationPolicy: "cancel_with_parent",
        });

        // 3. Alice reads composition tree cleanly.
        const tree = yield* rpc.getCompositionTree({ rootRunId }, ALICE_SESSION);
        assert.strictEqual(tree.rootRunId, rootRunId);
        assert.strictEqual(tree.nodes.length, 3);
        assert.deepStrictEqual(
          tree.nodes.map((n) => n.edgeKind),
          ["call", "send_task", "send_task"],
        );

        // 4. Bob (different project) and MCP sessions are refused.
        const bobRead = yield* Effect.exit(rpc.getCompositionTree({ rootRunId }, BOB_SESSION));
        assert.isTrue(Exit.isFailure(bobRead));
        const mcpRead = yield* Effect.exit(rpc.listPilotWorkflows({}, MCP_SESSION));
        assert.isTrue(Exit.isFailure(mcpRead));

        // 5. Alice cancels root node: cascades to Call + cancel_with_parent task, preserves independent task!
        const cancelRes = yield* rpc.cancelNode(
          {
            runId: rootRunId,
            reason: TrimmedNonEmptyString.make("pm_requested_stop"),
          },
          ALICE_SESSION,
        );
        assert.isTrue(cancelRes.cancelledRunIds.includes(rootRunId));
        assert.isTrue(cancelRes.cancelledRunIds.includes(cascadingTask.childRunId));
        assert.isFalse(cancelRes.cancelledRunIds.includes(independentTask.childRunId));

        const treeAfter = yield* rpc.getCompositionTree({ rootRunId }, ALICE_SESSION);
        const independentNode = treeAfter.nodes.find((n) => n.runId === independentTask.childRunId);
        const cascadingNode = treeAfter.nodes.find((n) => n.runId === cascadingTask.childRunId);
        assert.strictEqual(independentNode?.status, "running");
        assert.strictEqual(cascadingNode?.status, "cancelled");

        const activeResources = yield* resources.inspectActiveResources();
        assert.strictEqual(activeResources.activeSlots.length, 0);
        assert.strictEqual(activeResources.activeLeases.length, 0);
        assert.strictEqual(activeResources.activeHolds.length, 0);
      }).pipe(Effect.provide(env.layer));
    },
  );
});

import {
  AuthOrchestrationReadScope,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  WorkerId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore, makeFakeWorkerRegistry } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { SchedulerPort } from "../../c1/ports/SchedulerPort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
import * as FleetScheduler from "./FleetScheduler.ts";
import { runSchedulerMigrations } from "./SchedulerMigrations.ts";
import * as SchedulerRpc from "./SchedulerRpc.ts";

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const PROJECT_BETA = ProjectId.make("proj:beta");
const REQ_ALPHA = FactoryRequestId.make("req:alpha-1");
const REQ_BETA = FactoryRequestId.make("req:beta-1");
const RUN_1 = FactoryRunId.make("run:1");
const STEP_1 = FactoryStepId.make("step:1");

const ALICE = SteeringAuthorId.make("pm-alice");
const BOB = SteeringAuthorId.make("pm-bob");
const ALICE_SESSION = { subject: ALICE, scopes: [AuthOrchestrationReadScope] };
const BOB_SESSION = { subject: BOB, scopes: [AuthOrchestrationReadScope] };
const MCP_SESSION = { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationReadScope] };

const makeRpcTestEnv = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeRegistry = makeFakeWorkerRegistry();
  const fakeRoles = makeFakeProjectRoleStore();
  const registryLayer = Layer.succeed(WorkerRegistryPort, fakeRegistry.service);
  const rolesLayer = Layer.succeed(ProjectRolePort, fakeRoles.service);

  const schedLayer = FleetScheduler.liveLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(sqlite, registryLayer)),
  );
  const rpcLayer = SchedulerRpc.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(schedLayer, rolesLayer)),
  );

  return { fakeRoles, layer: rpcLayer };
};

describe("SchedulerRpc", () => {
  it.effect(
    "returns live pool occupancy, project-scoped queues, and request placement with multi-PM ACL enforcement",
    () => {
      const env = makeRpcTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const roles = yield* ProjectRolePort;
        const rpc = yield* SchedulerRpc.SchedulerRpc;

        // Register two PMs on separate projects.
        env.fakeRoles.registerPrincipal({
          subject: ALICE,
          actorId: ALICE,
          displayName: "Alice PM",
        });
        env.fakeRoles.registerPrincipal({
          subject: BOB,
          actorId: BOB,
          displayName: "Bob PM",
        });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: ALICE, role: "pm" });
        yield* roles.setRole({ projectId: PROJECT_BETA, actorId: BOB, role: "pm" });
        yield* roles.bindRequestProject(REQ_ALPHA, PROJECT_ALPHA);
        yield* roles.bindRequestProject(REQ_BETA, PROJECT_BETA);

        // Enroll 1 Mac worker (1 interactive, 2 headless).
        yield* registry.enroll({
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });

        // Assign REQ_ALPHA to the single interactive slot; queue REQ_BETA behind it.
        const a1 = yield* scheduler.requestSlot({
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_000,
        });
        assert.strictEqual(a1._tag, "Assigned");

        const qBeta = yield* scheduler.requestSlot({
          requestId: REQ_BETA,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_BETA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_100,
        });
        assert.strictEqual(qBeta._tag, "Queued");

        // Alice sees slot occupancy and ZERO queues from Bob's project.
        const aliceState = yield* rpc.getSchedulerState({}, ALICE_SESSION);
        assert.strictEqual(aliceState.interactiveOccupied, 1);
        assert.strictEqual(aliceState.interactiveTotal, 1);
        assert.strictEqual(aliceState.headlessOccupied, 0);
        assert.strictEqual(aliceState.headlessTotal, 2);
        assert.strictEqual(aliceState.queues.length, 0);

        // Bob sees his own queued request when querying unfiltered or for PROJECT_BETA.
        const bobState = yield* rpc.getSchedulerState({ projectId: PROJECT_BETA }, BOB_SESSION);
        assert.strictEqual(bobState.queues.length, 1);
        assert.strictEqual(bobState.queues[0]?.requestId, REQ_BETA);

        // Alice is denied explicit access to PROJECT_BETA scheduler state.
        const aliceDeniedState = yield* Effect.flip(
          rpc.getSchedulerState({ projectId: PROJECT_BETA }, ALICE_SESSION),
        );
        assert.strictEqual(aliceDeniedState.reason, "not_permitted");

        // Alice can inspect REQ_ALPHA placement, but NOT REQ_BETA placement.
        const alphaPlacement = yield* rpc.getRequestPlacement(
          { requestId: REQ_ALPHA },
          ALICE_SESSION,
        );
        assert.isNotNull(alphaPlacement.placement);
        assert.strictEqual(
          alphaPlacement.placement?.activeWorkerId,
          WorkerId.make("mac-runner-01"),
        );

        const aliceDeniedBeta = yield* Effect.flip(
          rpc.getRequestPlacement({ requestId: REQ_BETA }, ALICE_SESSION),
        );
        assert.strictEqual(aliceDeniedBeta.reason, "not_permitted");

        // Bob can inspect REQ_BETA placement (shows queue wait).
        const bobPlacement = yield* rpc.getRequestPlacement({ requestId: REQ_BETA }, BOB_SESSION);
        assert.isNotNull(bobPlacement.placement?.queueWait);
        assert.strictEqual(
          bobPlacement.placement?.queueWait?.waitingReason,
          "Waiting for an iOS simulator. The Mac slot is occupied.",
        );

        // MCP client session is rejected.
        const mcpDenied = yield* Effect.flip(rpc.getSchedulerState({}, MCP_SESSION));
        assert.strictEqual(mcpDenied.reason, "not_permitted");
      }).pipe(Effect.provide(env.layer));
    },
  );
});

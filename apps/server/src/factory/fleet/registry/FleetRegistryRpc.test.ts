import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SlotId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  WorkerId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { LeasePort } from "../../c1/ports/LeasePort.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import * as FleetRegistryRpc from "./FleetRegistryRpc.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "rpc-test-secret" }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, registry)));
  const roles = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
  const identity = ProjectRoleStore.steeringIdentityLayer.pipe(Layer.provide(roles));
  const rpc = FleetRegistryRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, identity, roles)),
  );
  return Layer.mergeAll(sqlite, registry, leases, roles, identity, rpc);
};

it.effect(
  "enforces operator role on fleet mutations, revokes leases on revokeWorker, and scopes listLeases per PM",
  () =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runRolesMigrations();

      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const leases = yield* LeasePort;
      const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      yield* roles.registerPrincipal({
        subject: "subj-op",
        actorId: SteeringAuthorId.make("op-global"),
        displayName: "Global Operator",
        globalOperator: true,
      });
      yield* roles.registerPrincipal({
        subject: "subj-alice",
        actorId: SteeringAuthorId.make("pm-alice"),
        displayName: "PM Alice",
      });
      yield* roles.setRole({
        projectId: projectAlpha,
        actorId: SteeringAuthorId.make("pm-alice"),
        role: "pm",
      });

      const opSession = { subject: "subj-op", scopes: [AuthOrchestrationOperateScope] } as const;
      const aliceSession = {
        subject: "subj-alice",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationOperateScope],
      } as const;

      // Non-operator PM cannot enroll workers.
      const pmEnrollErr = yield* rpc
        .enrollWorker(
          {
            hostName: "mac-01",
            os: "macos",
            capabilities: ["os.macos"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 1,
          },
          aliceSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(pmEnrollErr.reason, "operator_required");

      // MCP client is denied even on reads.
      const mcpReadErr = yield* rpc.listWorkers({}, mcpSession).pipe(Effect.flip);
      assert.strictEqual(mcpReadErr.reason, "not_permitted");

      // Operator enrolls two workers, updates labels, and drains one.
      const enrolled1 = yield* rpc.enrollWorker(
        {
          workerId: WorkerId.make("mac-01"),
          hostName: "mac-01.local",
          os: "macos",
          labels: { pool: TrimmedNonEmptyString.make("mac") },
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        },
        opSession,
      );
      const enrolled2 = yield* rpc.enrollWorker(
        {
          workerId: WorkerId.make("linux-01"),
          hostName: "linux-01.local",
          os: "linux",
          capabilities: ["os.linux", "browser.chromium"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 4,
        },
        opSession,
      );

      const updated = yield* rpc.updateLabels(
        {
          workerId: enrolled1.worker.workerId,
          labels: { pool: TrimmedNonEmptyString.make("mac-primary") },
        },
        opSession,
      );
      assert.strictEqual(updated.worker.labels["pool"], "mac-primary");

      // Acquire leases on both projects.
      yield* leases.acquire({
        workerId: enrolled1.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:alpha"),
        runId: FactoryRunId.make("run:alpha"),
        stepId: FactoryStepId.make("step:alpha"),
        attemptId: FactoryAttemptId.make("att:alpha"),
        slotId: SlotId.make("slot:a1"),
        poolKind: "interactive",
        emitterId: FactoryEmitterId.make("emit:a"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 60_000,
      });
      yield* leases.acquire({
        workerId: enrolled2.worker.workerId,
        projectId: projectBeta,
        requestId: FactoryRequestId.make("req:beta"),
        runId: FactoryRunId.make("run:beta"),
        stepId: FactoryStepId.make("step:beta"),
        attemptId: FactoryAttemptId.make("att:beta"),
        slotId: SlotId.make("slot:b1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:b"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 60_000,
      });

      // PM Alice sees ONLY project-alpha leases; explicit filter on project-beta is forbidden.
      const aliceLeases = yield* rpc.listLeases({ activeOnly: true }, aliceSession);
      assert.strictEqual(aliceLeases.leases.length, 1);
      assert.strictEqual(aliceLeases.leases[0]!.projectId, projectAlpha);

      const aliceBetaErr = yield* rpc
        .listLeases({ projectId: projectBeta }, aliceSession)
        .pipe(Effect.flip);
      assert.strictEqual(aliceBetaErr.reason, "not_permitted");

      // Operator sees both leases.
      const opLeases = yield* rpc.listLeases({ activeOnly: true }, opSession);
      assert.strictEqual(opLeases.leases.length, 2);

      // Operator drains linux-01 and revokes mac-01 (which revokes its active lease).
      const drained = yield* rpc.drainWorker(
        { workerId: enrolled2.worker.workerId, reason: "maintenance" },
        opSession,
      );
      assert.strictEqual(drained.worker.status, "draining");

      const revoked = yield* rpc.revokeWorker(
        {
          workerId: enrolled1.worker.workerId,
          reason: TrimmedNonEmptyString.make("hardware retired"),
        },
        opSession,
      );
      assert.strictEqual(revoked.worker.status, "revoked");
      assert.strictEqual(revoked.revokedLeasesCount, 1);
      assert.isTrue(revoked.wipeRequested);
      assert.isTrue(revoked.auditNote.includes("cannot be cryptographically recalled"));

      const workers = yield* rpc.listWorkers({}, opSession);
      assert.strictEqual(workers.workers.length, 2);
    }).pipe(Effect.provide(makeTestLayer())),
);

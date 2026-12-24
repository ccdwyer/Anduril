// oxlint-disable effecttsgo/node-builtin-import -- Ephemeral temp dirs and SHA-256 digests for real-SQLite E2E integration tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { LOCAL_COORDINATOR_WORKER_ID, SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId, SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { revokeSentBackLeases } from "../evidence/decisions/SendBack.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import * as CheckpointRestorer from "./checkpoints/CheckpointRestorer.ts";
import * as WorkerAgent from "./worker/WorkerAgent.ts";
import * as ProjectAccessGuard from "../roles/ProjectAccessGuard.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { hasPendingC1Migrations, runC1Migrations } from "./FleetMigrations.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import * as C1Runtime from "./FleetRuntime.ts";
import { C1RpcGateway, C1WorkerHttpGateway, type C1RpcSession } from "./FleetGateways.ts";
import { CheckpointPort } from "./checkpoints/CheckpointPort.ts";
import { LeaseFenceVerifierPort, layerPassThrough } from "./leases/LeaseFenceVerifierPort.ts";
import { LeasePort } from "./leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { SchedulerPort } from "./scheduler/SchedulerPort.ts";
import { WorkerRegistryPort } from "./registry/WorkerRegistryPort.ts";

const sha256Bytes = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const OPERATOR_SESSION: C1RpcSession = {
  subject: "user:operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const ALICE_SESSION: C1RpcSession = {
  subject: "oidc:alice",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const BOB_SESSION: C1RpcSession = {
  subject: "oidc:bob",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: 3 },
        );
        return { stdout, stderr, exitCode };
      }),
    );
    if (result.exitCode !== 0) {
      return yield* Effect.die(
        `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr}`,
      );
    }
    return result.stdout.trim();
  });

const makeC1IntegrationLayer = (input: {
  readonly stateDir: string;
  readonly filename?: string;
  readonly now: () => number;
  readonly leaseReaper?: C1Runtime.C1LeaseReaperOptions;
}) => {
  const baseLayer = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: input.filename ?? ":memory:" }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-c1-e2e-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const c1 = C1Runtime.layerWith({
    ...(input.leaseReaper ? { leaseReaper: input.leaseReaper } : {}),
    workerRegistry: { signingSecret: "c1-e2e-signing-secret", now: input.now },
    leaseStore: { now: input.now },
    leaseFenceVerifier: { now: input.now },
    projectRoleStore: { now: input.now },
    checkpointStore: { checkpointsDir: `${input.stateDir}/factory/checkpoints` },
    isolationProbe: { rootDir: `${input.stateDir}/isolation`, now: input.now },
    workerAgent: { now: input.now },
  });

  // Wire B1/B2 consumers with the live C1 `LeaseFenceVerifierPort` to verify end-to-end fencing.
  const coordinator = FactoryCoordinator.layer.pipe(Layer.provide(c1));
  const steeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(coordinator, SteeringIdentity.layer)),
  );
  const drainControl = FactoryDrainControl.layer.pipe(Layer.provide(steeringCoordinator));
  const sender = Layer.succeed(
    OutboundEffectSender.OutboundEffectSender,
    OutboundEffectSender.OutboundEffectSender.of({
      capabilities: () => ({ idempotent: true, readback: false }),
      send: () => Effect.succeed({ _tag: "Confirmed" as const, remoteRef: "preview:ok" }),
      readback: () => Effect.succeed({ _tag: "Unknown" as const }),
    }),
  );
  const outbound = OutboundDispatcher.layerWith({
    sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
  }).pipe(Layer.provide(Layer.mergeAll(sender, drainControl, steeringCoordinator, c1)));
  const artifacts = ArtifactStore.layer.pipe(Layer.provide(c1));

  return Layer.mergeAll(c1, coordinator, outbound, artifacts).pipe(
    Layer.provide(layerEnvironmentAuthTest),
    Layer.provideMerge(baseLayer),
  );
};

describe("Milestone C1 Wave 2 end-to-end integration on real SQLite", () => {
  it.effect("recovers only abandoned local placements when the fleet restarts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-restart-" });
        const layer = () =>
          makeC1IntegrationLayer({
            stateDir,
            filename: `${stateDir}/fleet.sqlite`,
            now: () => 0,
          });
        const remote = WorkerId.make("remote");
        const request = (id: string, capability: "os.linux" | "node.build") => ({
          requestId: FactoryRequestId.make(id),
          projectId: PROJECT_ALPHA,
          runId: FactoryRunId.make(id),
          stepId: FactoryStepId.make(id),
          requiredPool: "headless" as const,
          requiredCapabilities: [capability],
          nowMs: 0,
        });
        yield* Effect.gen(function* () {
          yield* runMigrations();
          const registry = yield* WorkerRegistryPort;
          const scheduler = yield* SchedulerPort;
          for (const [workerId, capability] of [
            [remote, "node.build"],
            [LOCAL_COORDINATOR_WORKER_ID, "os.linux"],
          ] as const) {
            const enrolled = yield* registry.enroll({
              workerId,
              hostName: "fixture",
              os: "linux",
              capabilities: [capability],
              interactiveSlotsTotal: 0,
              headlessSlotsTotal: 1,
            });
            yield* registry.checkIn({ workerId, bearerToken: enrolled.enrollmentToken });
            const placed = yield* scheduler.requestSlot(request(workerId, capability));
            assert.strictEqual(placed._tag, "Assigned");
          }
          // Workspace preparation can span many sweeps before either lease exists.
          yield* TestClock.adjust("5 minutes");
          assert.lengthOf(yield* scheduler.listSlots({ occupiedOnly: true }), 2);
        }).pipe(Effect.provide(layer()));

        const lease = yield* Effect.gen(function* () {
          const scheduler = yield* SchedulerPort;
          const occupied = yield* scheduler.listSlots({ occupiedOnly: true });
          assert.deepStrictEqual(
            occupied.map((slot) => slot.workerId),
            [remote],
          );
          const next = yield* scheduler.requestSlot(request("next", "os.linux"));
          if (next._tag !== "Assigned") return assert.fail("Expected reclaimed slot");
          const competing = yield* scheduler.requestSlot(request("other", "os.linux"));
          assert.strictEqual(competing._tag, "Queued");
          const leases = yield* LeasePort;
          const input = {
            ...request("next", "os.linux"),
            workerId: LOCAL_COORDINATOR_WORKER_ID,
            slotId: next.slot.slotId,
            poolKind: "headless",
            slotPolicy: "scheduled",
            attemptId: FactoryAttemptId.make("attempt"),
            emitterId: FactoryEmitterId.make("emitter"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            ttlMs: 30_000,
          } as const;
          const stale = yield* leases
            .acquire({ ...input, ...request(LOCAL_COORDINATOR_WORKER_ID, "os.linux") })
            .pipe(Effect.flip);
          assert.strictEqual(stale.reason, "lease_conflict");
          return yield* leases.acquire(input);
        }).pipe(Effect.provide(layer()));

        yield* Effect.gen(function* () {
          const scheduler = yield* SchedulerPort;
          const leases = yield* LeasePort;
          const sql = yield* SqlClient.SqlClient;
          assert.lengthOf(yield* scheduler.listSlots({ occupiedOnly: true }), 2);
          assert.isTrue((yield* leases.verifyActiveFence(lease)).valid);
          yield* sql.withTransaction(revokeSentBackLeases(sql, lease.runId, 1));
          assert.isFalse((yield* leases.verifyActiveFence(lease)).valid);
          assert.strictEqual(
            (yield* scheduler.requestSlot(request("other", "os.linux")))._tag,
            "Assigned",
          );
          assert.lengthOf(yield* scheduler.listSlots({ workerId: remote, occupiedOnly: true }), 1);
        }).pipe(Effect.provide(layer()));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the configured queue timeout before the next background sweep", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-e2e-queue-" });
        const layer = makeC1IntegrationLayer({
          stateDir,
          now: () => 0,
          leaseReaper: { staleQueueTtlMs: 1_000, intervalMs: 30_000 },
        });
        yield* Effect.gen(function* () {
          yield* runMigrations();
          const scheduler = yield* SchedulerPort;
          const request = (id: string, nowMs: number) =>
            scheduler.requestSlot({
              requestId: FactoryRequestId.make(id),
              projectId: PROJECT_ALPHA,
              runId: FactoryRunId.make("run:waiting"),
              stepId: FactoryStepId.make("step:waiting"),
              requiredPool: "headless",
              requiredCapabilities: ["os.linux"],
              nowMs,
            });
          yield* request("req:expired", 0);
          yield* request("req:current", 1_000);
          assert.deepStrictEqual(
            (yield* scheduler.getQueueState()).map((entry) => entry.requestId),
            ["req:current"],
          );
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "1. runs full runMigrations() including all 4 C1 ledgers idempotently and read-only under PRAGMA query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingMigrations());
        assert.isTrue(yield* hasPendingC1Migrations());

        yield* runMigrations();
        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingC1Migrations());

        // Verify all 4 independent C1 migration ledgers and core tables exist.
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `;
        const tableNames = new Set(tables.map((row) => row.name));
        for (const expected of [
          "factory_fleet_sql_migrations",
          "factory_roles_sql_migrations",
          "factory_scheduler_sql_migrations",
          "factory_checkpoint_sql_migrations",
          "factory_fleet_workers",
          "factory_fleet_worker_credentials",
          "factory_fleet_revocations",
          "factory_fleet_leases",
          "factory_fleet_lease_fences",
          "factory_project_principals",
          "factory_project_memberships",
          "factory_request_project_map",
          "factory_scheduler_slots",
          "factory_scheduler_queue",
          "factory_request_affinity",
          "factory_placement_history",
          "factory_checkpoints",
          "factory_checkpoint_restores",
        ]) {
          assert.isTrue(tableNames.has(expected), `Expected table ${expected} to exist`);
        }

        // Second run is a clean no-op, and query_only mode never acquires a write lock.
        assert.deepStrictEqual(yield* runC1Migrations(), []);
        assert.deepStrictEqual(yield* runMigrations(), []);
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingC1Migrations());
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "2. enrolls mac-1, mac-2, and linux-1; enforces strict pool separation, exact Mac simulator wait message, and zero forced fallback when linux-1 drains",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-e2e-sched-" });
          let nowMs = 1_700_000_000_000;

          yield* TestClock.setTime(nowMs);
          const layer = makeC1IntegrationLayer({ stateDir: tmpRoot, now: () => nowMs });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const registry = yield* WorkerRegistryPort;
            const scheduler = yield* SchedulerPort;
            const rpc = yield* C1RpcGateway;
            const roleStore = yield* ProjectRoleStore.ProjectRoleStore;

            yield* roleStore.registerPrincipal({
              subject: OPERATOR_SESSION.subject,
              actorId: SteeringAuthorId.make("op:fleet"),
              displayName: "Fleet Operator",
              globalOperator: true,
            });

            // Enroll 2 Mac workers (1 interactive + 2 headless each) and 1 Linux React-Web worker.
            const mac1 = yield* rpc.enrollWorker(
              {
                workerId: WorkerId.make("mac-1"),
                hostName: TrimmedNonEmptyString.make("mac-1.local"),
                os: "macos",
                capabilities: ["os.macos", "ios.simulator", "xcode.build", "node.build"],
                interactiveSlotsTotal: 1,
                headlessSlotsTotal: 2,
              },
              OPERATOR_SESSION,
            );
            const mac2 = yield* rpc.enrollWorker(
              {
                workerId: WorkerId.make("mac-2"),
                hostName: TrimmedNonEmptyString.make("mac-2.local"),
                os: "macos",
                capabilities: ["os.macos", "ios.simulator", "xcode.build", "node.build"],
                interactiveSlotsTotal: 1,
                headlessSlotsTotal: 2,
              },
              OPERATOR_SESSION,
            );
            const linux1 = yield* rpc.enrollWorker(
              {
                workerId: WorkerId.make("linux-1"),
                hostName: TrimmedNonEmptyString.make("linux-1.local"),
                os: "linux",
                capabilities: ["os.linux", "browser.chromium", "node.build"],
                interactiveSlotsTotal: 1,
                headlessSlotsTotal: 2,
              },
              OPERATOR_SESSION,
            );

            for (const enrolled of [mac1, mac2, linux1]) {
              yield* registry.checkIn({
                workerId: enrolled.worker.workerId,
                bearerToken: enrolled.enrollmentToken,
              });
            }

            // Occupy all headless slots on mac-1 and mac-2 — interactive slots must stay completely untouched!
            for (let i = 1; i <= 4; i++) {
              const res = yield* scheduler.requestSlot({
                requestId: FactoryRequestId.make(`req:headless-${i}`),
                runId: FactoryRunId.make(`run:headless-${i}`),
                stepId: FactoryStepId.make(`step:headless-${i}`),
                projectId: PROJECT_ALPHA,
                requiredPool: "headless",
                requiredCapabilities: ["os.macos", "node.build"],
                nowMs: (nowMs += 100),
              });
              assert.strictEqual(res._tag, "Assigned");
              if (res._tag === "Assigned") {
                assert.strictEqual(res.slot.poolKind, "headless");
              }
            }

            // A 5th Mac headless job must queue — it NEVER steals an interactive Mac slot.
            const headlessOverflow = yield* scheduler.requestSlot({
              requestId: FactoryRequestId.make("req:headless-5"),
              runId: FactoryRunId.make("run:headless-5"),
              stepId: FactoryStepId.make("step:headless-5"),
              projectId: PROJECT_ALPHA,
              requiredPool: "headless",
              requiredCapabilities: ["os.macos", "node.build"],
              nowMs: (nowMs += 100),
            });
            assert.strictEqual(headlessOverflow._tag, "Queued");

            // Now fill BOTH Mac interactive iOS simulator slots (proving strict pool separation).
            const ios1 = yield* scheduler.requestSlot({
              requestId: FactoryRequestId.make("req:ios-1"),
              runId: FactoryRunId.make("run:ios-1"),
              stepId: FactoryStepId.make("step:ios-1"),
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.macos", "ios.simulator"],
              nowMs: (nowMs += 100),
            });
            const ios2 = yield* scheduler.requestSlot({
              requestId: FactoryRequestId.make("req:ios-2"),
              runId: FactoryRunId.make("run:ios-2"),
              stepId: FactoryStepId.make("step:ios-2"),
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.macos", "ios.simulator"],
              nowMs: (nowMs += 100),
            });
            assert.strictEqual(ios1._tag, "Assigned");
            assert.strictEqual(ios2._tag, "Assigned");

            // A 3rd iOS simulator request must receive the exact PM-visible wait message.
            const ios3 = yield* scheduler.requestSlot({
              requestId: FactoryRequestId.make("req:ios-3"),
              runId: FactoryRunId.make("run:ios-3"),
              stepId: FactoryStepId.make("step:ios-3"),
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.macos", "ios.simulator"],
              nowMs: (nowMs += 100),
            });
            assert.strictEqual(ios3._tag, "Queued");
            if (ios3._tag === "Queued") {
              assert.strictEqual(
                ios3.queueState.waitingReason,
                "Waiting for an iOS simulator. Both Mac slots are occupied.",
              );
              assert.strictEqual(ios3.queueState.occupiedCount, 2);
              assert.strictEqual(ios3.queueState.totalMatchingSlots, 2);
            }

            // Drain linux-1 -> Linux web job must wait visibly with ZERO forced fallback onto Mac!
            yield* registry.drain(WorkerId.make("linux-1"), "kernel maintenance");
            const webQueued = yield* scheduler.requestSlot({
              requestId: FactoryRequestId.make("req:web-linux-only"),
              runId: FactoryRunId.make("run:web-linux-only"),
              stepId: FactoryStepId.make("step:web-linux-only"),
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.linux", "browser.chromium"],
              nowMs: (nowMs += 100),
            });
            assert.strictEqual(webQueued._tag, "Queued");
            if (webQueued._tag === "Queued") {
              assert.strictEqual(webQueued.queueState.totalMatchingSlots, 0);
              assert.include(webQueued.queueState.waitingReason, "os.linux");
            }

            // Verify scheduler RPC surfaces the exact occupancy and queues.
            const state = yield* rpc.getSchedulerState(
              { projectId: PROJECT_ALPHA },
              OPERATOR_SESSION,
            );
            assert.strictEqual(state.interactiveOccupied, 2);
            assert.strictEqual(state.interactiveTotal, 2);
            assert.strictEqual(state.headlessOccupied, 4);
            assert.strictEqual(state.headlessTotal, 4);
            assert.strictEqual(state.queues.length, 3);

            yield* rpc.resumeWorker({ workerId: WorkerId.make("linux-1") }, OPERATOR_SESSION);
            const resumed = yield* rpc.getSchedulerState(
              { projectId: PROJECT_ALPHA },
              OPERATOR_SESSION,
            );
            assert.strictEqual(resumed.interactiveTotal, 3);
            assert.strictEqual(resumed.headlessTotal, 6);
            assert.strictEqual(resumed.interactiveOccupied, 2);
            const retried = yield* scheduler.requestSlot({
              requestId: FactoryRequestId.make("req:web-linux-only"),
              runId: FactoryRunId.make("run:web-linux-only"),
              stepId: FactoryStepId.make("step:web-linux-only"),
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.linux", "browser.chromium"],
              nowMs: (nowMs += 100),
            });
            if (retried._tag !== "Assigned") return assert.fail("queued work must resume");
            assert.strictEqual(retried.slot.workerId, "linux-1");
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "3. races atomic lease, saves secret-free checkpoint on mac-1, drains mac-1 -> affinity move to mac-2, restores git workspace, and rejects stale fence on OutboundDispatcher, ArtifactStore, and WorkerHttpHandler",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-e2e-fence-" });
          const mac1Repo = path.join(tmpRoot, "mac-1-workspace");
          const mac2Repo = path.join(tmpRoot, "mac-2-workspace");
          let nowMs = 1_700_000_000_000;

          // Prepare real git repos for mac-1 and mac-2.
          yield* fs.makeDirectory(path.join(mac1Repo, "src"), { recursive: true });
          yield* runGit(mac1Repo, ["init", "-b", "main"]);
          yield* runGit(mac1Repo, ["config", "user.name", "C1 Test"]);
          yield* runGit(mac1Repo, ["config", "user.email", "c1@test.local"]);
          yield* fs.writeFileString(
            path.join(mac1Repo, "pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n",
          );
          yield* fs.writeFileString(
            path.join(mac1Repo, "src", "feature.ts"),
            "export const value = 1;\n",
          );
          yield* runGit(mac1Repo, ["add", "."]);
          yield* runGit(mac1Repo, ["commit", "-m", "base"]);
          const baseCommit = yield* runGit(mac1Repo, ["rev-parse", "HEAD"]);

          yield* runGit(tmpRoot, ["clone", mac1Repo, mac2Repo]);
          yield* runGit(mac2Repo, ["config", "user.name", "C1 Test"]);
          yield* runGit(mac2Repo, ["config", "user.email", "c1@test.local"]);

          // Make an uncommitted clean edit on mac-1.
          const editedSource = "export const value = 42;\nexport const moved = true;\n";
          yield* fs.writeFileString(path.join(mac1Repo, "src", "feature.ts"), editedSource);

          const layer = makeC1IntegrationLayer({ stateDir: tmpRoot, now: () => nowMs });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const registry = yield* WorkerRegistryPort;
            const leases = yield* LeasePort;
            const scheduler = yield* SchedulerPort;
            const checkpoints = yield* CheckpointPort;
            const restorer = yield* CheckpointRestorer.CheckpointRestorer;
            const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
            const outbound = yield* OutboundDispatcher.OutboundDispatcher;
            const artifacts = yield* ArtifactStorePort;
            const workerHttp = yield* C1WorkerHttpGateway;
            const verifier = yield* LeaseFenceVerifierPort;

            const mac1 = yield* registry.enroll({
              workerId: WorkerId.make("mac-1"),
              hostName: "mac-1.local",
              os: "macos",
              allowedProjectIds: [PROJECT_ALPHA],
              capabilities: ["os.macos", "ios.simulator", "node.build"],
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 1,
            });
            const mac2 = yield* registry.enroll({
              workerId: WorkerId.make("mac-2"),
              hostName: "mac-2.local",
              os: "macos",
              allowedProjectIds: [PROJECT_ALPHA],
              capabilities: ["os.macos", "ios.simulator", "node.build"],
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 1,
            });

            for (const enrolled of [mac1, mac2]) {
              yield* registry.checkIn({
                workerId: enrolled.worker.workerId,
                bearerToken: enrolled.enrollmentToken,
              });
            }

            const requestId = FactoryRequestId.make("req:move-1");
            const runId = FactoryRunId.make("run:move-1");
            const stepId = FactoryStepId.make("step:move-1");
            const attempt1 = FactoryAttemptId.make("att:mac-1");
            const attempt2 = FactoryAttemptId.make("att:mac-2");
            const emitter1 = FactoryEmitterId.make("runner:mac-1");
            const emitter2 = FactoryEmitterId.make("runner:mac-2");

            // Schedule initially onto mac-1.
            const slot1Res = yield* scheduler.requestSlot({
              requestId,
              runId,
              stepId,
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.macos", "ios.simulator"],
              preferredWorkerId: WorkerId.make("mac-1"),
              nowMs,
            });
            assert.strictEqual(slot1Res._tag, "Assigned");
            if (slot1Res._tag !== "Assigned") return;
            assert.strictEqual(slot1Res.workerId, "mac-1");

            // Concurrent atomic lease race between mac-1 and mac-2 for the same step -> strictly 1 winner!
            const raceExits = yield* Effect.all(
              [
                Effect.exit(
                  leases.acquire({
                    workerId: WorkerId.make("mac-1"),
                    projectId: PROJECT_ALPHA,
                    requestId,
                    runId,
                    stepId,
                    attemptId: attempt1,
                    slotId: slot1Res.slot.slotId,
                    poolKind: "interactive",
                    emitterId: emitter1,
                    emitterEpoch: FactoryEmitterEpoch.make(1),
                    ttlMs: 30_000,
                    nowMs,
                  }),
                ),
                Effect.exit(
                  leases.acquire({
                    workerId: WorkerId.make("mac-2"),
                    projectId: PROJECT_ALPHA,
                    requestId,
                    runId,
                    stepId,
                    attemptId: attempt2,
                    slotId: SlotId.make("mac-2:interactive:1"),
                    poolKind: "interactive",
                    emitterId: emitter2,
                    emitterEpoch: FactoryEmitterEpoch.make(1),
                    ttlMs: 30_000,
                    nowMs,
                  }),
                ),
              ],
              { concurrency: "unbounded" },
            );
            const winners = raceExits.filter(Exit.isSuccess);
            const losers = raceExits.filter(Exit.isFailure);
            assert.strictEqual(winners.length, 1);
            assert.strictEqual(losers.length, 1);

            // Normalize so mac-1 owns the active fence for the checkpoint/drain flow.
            const initialWinner = winners[0]!.value;
            let lease1 = initialWinner;
            if (initialWinner.workerId !== "mac-1") {
              yield* leases.release({
                leaseId: initialWinner.leaseId,
                workerId: initialWinner.workerId,
                fenceToken: initialWinner.fenceToken,
                nowMs: (nowMs += 100),
              });
              lease1 = yield* leases.acquire({
                workerId: WorkerId.make("mac-1"),
                projectId: PROJECT_ALPHA,
                requestId,
                runId,
                stepId,
                attemptId: attempt1,
                slotId: slot1Res.slot.slotId,
                poolKind: "interactive",
                emitterId: emitter1,
                emitterEpoch: FactoryEmitterEpoch.make(1),
                ttlMs: 30_000,
                nowMs: (nowMs += 100),
              });
            }

            // Register attempt1 in FactoryCoordinator cleanly (no fence-increment loop needed after S2-02).
            const coordFence1 = yield* coordinator.registerAttempt({
              attemptId: attempt1,
              requestId,
              runId,
              stepId,
              parentStepId: null,
              label: "iOS build on mac-1",
            });
            assert.strictEqual(coordFence1, lease1.fenceToken);
            yield* coordinator.bindEmitter({ attemptId: attempt1, emitterId: emitter1 });
            const handshake1 = yield* coordinator.openEmitterEpoch(emitter1, (emitterEpoch) => ({
              eventId: FactoryEventId.make(`hs:mac1:${emitterEpoch}`),
              requestId,
              runId,
              stepId,
              attemptId: attempt1,
              turnEpoch: null,
              leaseFence: lease1.fenceToken,
              emitterId: emitter1,
              emitterEpoch,
              sourceSeq: 0,
              observedAt: nowMs,
              replayed: false,
              kind: "liveness",
              label: "mac-1 connected",
              payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
            }));
            assert.isFalse(handshake1.event.late);
            const turnEpoch1 = yield* coordinator.beginTurn(attempt1);

            // Capture workspace state on mac-1.
            const captured = yield* restorer.captureWorkspaceState(mac1Repo);
            assert.strictEqual(captured.sourceCommit, baseCommit);

            // Mandatory secret scan MUST reject leaked secrets before persisting any bytes!
            const secretErr = yield* Effect.flip(
              checkpoints.save({
                checkpointId: FactoryCheckpointId.make("ckpt:leaked-secret"),
                projectId: PROJECT_ALPHA,
                requestId,
                runId,
                stepId,
                attemptId: attempt1,
                sourceWorkerId: WorkerId.make("mac-1"),
                leaseFence: lease1.fenceToken,
                sourceCommit: captured.sourceCommit,
                dependencyLockHash: captured.dependencyLockHash,
                uncommittedDiffBytes: new TextEncoder().encode(
                  "diff --git a/.env b/.env\n+ANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890abcdef\n",
                ),
                intentRevision: FactoryIntentRevision.make(0),
                turnSummary: "Leaked key attempt",
                openWaits: [],
              }),
            );
            assert.strictEqual(secretErr.reason, "checkpoint_secret_detected");
            assert.isTrue(
              Option.isNone(yield* checkpoints.get(FactoryCheckpointId.make("ckpt:leaked-secret"))),
            );

            // Save clean secret-free checkpoint on mac-1.
            const ckptId = FactoryCheckpointId.make("ckpt:mac1-clean");
            const savedCkpt = yield* checkpoints.save({
              checkpointId: ckptId,
              projectId: PROJECT_ALPHA,
              requestId,
              runId,
              stepId,
              attemptId: attempt1,
              sourceWorkerId: WorkerId.make("mac-1"),
              leaseFence: lease1.fenceToken,
              sourceCommit: captured.sourceCommit,
              dependencyLockHash: captured.dependencyLockHash,
              uncommittedDiffBytes: captured.uncommittedDiffBytes,
              intentRevision: FactoryIntentRevision.make(0),
              turnSummary: "Implemented feature.ts update before drain",
              openWaits: [],
            });
            assert.strictEqual(savedCkpt.secretScanPassed, true);

            // Drain mac-1, release its slot & lease, and request next slot -> affinity move to mac-2!
            yield* registry.drain(WorkerId.make("mac-1"), "OS security update");
            yield* scheduler.releaseSlot(slot1Res.slot.slotId, (nowMs += 100));
            yield* leases.release({
              leaseId: lease1.leaseId,
              workerId: WorkerId.make("mac-1"),
              fenceToken: lease1.fenceToken,
              nowMs: (nowMs += 100),
            });

            const slot2Res = yield* scheduler.requestSlot({
              requestId,
              runId,
              stepId,
              projectId: PROJECT_ALPHA,
              requiredPool: "interactive",
              requiredCapabilities: ["os.macos", "ios.simulator"],
              nowMs: (nowMs += 100),
            });
            assert.strictEqual(slot2Res._tag, "Assigned");
            if (slot2Res._tag !== "Assigned") return;
            assert.strictEqual(slot2Res.workerId, "mac-2");
            assert.strictEqual(slot2Res.reassignmentReason, "preferred_worker_draining");

            const placementOpt = yield* scheduler.getRequestPlacement(requestId);
            assert.isTrue(Option.isSome(placementOpt));
            if (Option.isSome(placementOpt)) {
              assert.strictEqual(placementOpt.value.activeWorkerId, "mac-2");
              assert.strictEqual(
                placementOpt.value.lastReassignmentReason,
                "preferred_worker_draining",
              );
              assert.strictEqual(placementOpt.value.history.length, 2);
            }

            // Acquire monotonic fence 2 on mac-2 and restore checkpoint onto mac-2's git workspace!
            const lease2 = yield* leases.acquire({
              workerId: WorkerId.make("mac-2"),
              projectId: PROJECT_ALPHA,
              requestId,
              runId,
              stepId,
              attemptId: attempt2,
              slotId: slot2Res.slot.slotId,
              poolKind: "interactive",
              emitterId: emitter2,
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 30_000,
              nowMs: (nowMs += 100),
            });
            assert.isAbove(lease2.fenceToken, lease1.fenceToken);

            const restored = yield* checkpoints.restoreToWorkspace({
              checkpointId: ckptId,
              targetWorkerId: WorkerId.make("mac-2"),
              targetWorkspacePath: mac2Repo,
              leaseFence: lease2.fenceToken,
              restoredAtMs: (nowMs += 100),
            });
            assert.strictEqual(restored.verifiedCommit, baseCommit);
            assert.strictEqual(restored.verifiedDependencyLockHash, captured.dependencyLockHash);
            assert.strictEqual(
              yield* fs.readFileString(path.join(mac2Repo, "src", "feature.ts")),
              editedSource,
            );

            // Mirror attempt2 in coordinator so mac-2's active fence passes coordinator + verifier.
            let coordFence2 = yield* coordinator.registerAttempt({
              attemptId: attempt2,
              requestId,
              runId,
              stepId,
              parentStepId: null,
              label: "iOS build resumed on mac-2",
            });
            while (coordFence2 < lease2.fenceToken) {
              coordFence2 = yield* coordinator.registerAttempt({
                attemptId: attempt2,
                requestId,
                runId,
                stepId,
                parentStepId: null,
                label: "iOS build resumed on mac-2",
              });
            }
            yield* coordinator.bindEmitter({ attemptId: attempt2, emitterId: emitter2 });
            const handshake2 = yield* coordinator.openEmitterEpoch(emitter2, (emitterEpoch) => ({
              eventId: FactoryEventId.make(`hs:mac2:${emitterEpoch}`),
              requestId,
              runId,
              stepId,
              attemptId: attempt2,
              turnEpoch: null,
              leaseFence: lease2.fenceToken,
              emitterId: emitter2,
              emitterEpoch,
              sourceSeq: 0,
              observedAt: nowMs,
              replayed: false,
              kind: "liveness",
              label: "mac-2 connected",
              payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
            }));
            assert.isFalse(handshake2.event.late);
            const turnEpoch2 = yield* coordinator.beginTurn(attempt2);

            // Prove stale fence from mac-1 is rejected by LeaseFenceVerifierPort on ALL THREE paths:
            // (A) Direct verifier & OutboundDispatcher.claim (and verify single-host pass-through still passes)
            const passThroughCheck = yield* Effect.flatMap(LeaseFenceVerifierPort, (v) =>
              v.verifyLeaseForEffect({
                requestId,
                stepId,
                attemptId: attempt1,
                leaseFence: lease1.fenceToken,
                emitterId: emitter1,
                emitterEpoch: handshake1.event.emitterEpoch,
              }),
            ).pipe(Effect.provide(layerPassThrough));
            assert.isTrue(passThroughCheck.valid);

            const staleCheck = yield* verifier.verifyLeaseForEffect({
              requestId,
              stepId,
              attemptId: attempt1,
              leaseFence: lease1.fenceToken,
              emitterId: emitter1,
              emitterEpoch: handshake1.event.emitterEpoch,
            });
            assert.isFalse(staleCheck.valid);

            const staleOutbound = yield* outbound.claim({
              effectKey: SteeringEffectKey.make("preview.web:stale-mac1"),
              effectType: "preview.web.publish",
              requestId,
              stepId,
              attemptId: attempt1,
              payload: JSON.stringify({ worker: "mac-1" }),
              fence: {
                leaseFence: lease1.fenceToken,
                emitterId: emitter1,
                emitterEpoch: handshake1.event.emitterEpoch,
                turnEpoch: turnEpoch1,
              },
            });
            assert.strictEqual(staleOutbound._tag, "Refused");
            if (staleOutbound._tag === "Refused") {
              assert.strictEqual(staleOutbound.reason, "stale_fence");
            }

            // Active fence from mac-2 succeeds on OutboundDispatcher.claim!
            const activeOutbound = yield* outbound.claim({
              effectKey: SteeringEffectKey.make("preview.web:active-mac2"),
              effectType: "preview.web.publish",
              requestId,
              stepId,
              attemptId: attempt2,
              payload: JSON.stringify({ worker: "mac-2" }),
              fence: {
                leaseFence: lease2.fenceToken,
                emitterId: emitter2,
                emitterEpoch: handshake2.event.emitterEpoch,
                turnEpoch: turnEpoch2,
              },
            });
            assert.strictEqual(activeOutbound._tag, "Claimed");

            // (B) ArtifactStore rejects stale mac-1 upload, accepts active mac-2 upload.
            const pngBytes = new TextEncoder().encode("fake-png-evidence-bytes");
            const pngSha = sha256Bytes(pngBytes);
            const staleArtifactErr = yield* Effect.flip(
              artifacts.record({
                artifactId: ArtifactId.make("art:stale-mac1"),
                requestId,
                runId,
                stepId,
                kind: "screenshot",
                mimeType: "image/png",
                bytes: pngBytes,
                workerId: WorkerId.make("mac-1"),
                projectId: PROJECT_ALPHA,
                leaseFence: lease1.fenceToken,
                binding: {
                  buildId: TrimmedNonEmptyString.make("build-1"),
                  headRevision: TrimmedNonEmptyString.make(baseCommit),
                  attemptId: attempt1,
                  criterionId: CriterionId.make("crit:ios-1"),
                  toolCallId: TrimmedNonEmptyString.make("tool:ios-1"),
                  contentSha256: pngSha,
                  intentRevision: FactoryIntentRevision.make(0),
                  viewers: [SteeringAuthorId.make("pm-alice")],
                },
              }),
            );
            assert.strictEqual(staleArtifactErr.reason, "not_permitted");

            const activeArtifact = yield* artifacts.record({
              artifactId: ArtifactId.make("art:active-mac2"),
              requestId,
              runId,
              stepId,
              kind: "screenshot",
              mimeType: "image/png",
              bytes: pngBytes,
              workerId: WorkerId.make("mac-2"),
              projectId: PROJECT_ALPHA,
              leaseFence: lease2.fenceToken,
              binding: {
                buildId: TrimmedNonEmptyString.make("build-2"),
                headRevision: TrimmedNonEmptyString.make(baseCommit),
                attemptId: attempt2,
                criterionId: CriterionId.make("crit:ios-1"),
                toolCallId: TrimmedNonEmptyString.make("tool:ios-2"),
                contentSha256: pngSha,
                intentRevision: FactoryIntentRevision.make(0),
                viewers: [SteeringAuthorId.make("pm-alice")],
              },
            });
            assert.strictEqual(activeArtifact.artifactId, "art:active-mac2");

            // (C) WorkerHttpHandler rejects stale fence on heartbeat and checkpoint upload with 409 stale_fence!
            const staleHb = yield* workerHttp.workerLeaseHeartbeat({
              workerId: WorkerId.make("mac-1"),
              authorizationHeader: `Bearer ${mac1.enrollmentToken}`,
              body: {
                leaseId: lease1.leaseId,
                fenceToken: lease1.fenceToken,
                extendTtlMs: 15_000,
                nowMs,
              },
            });
            assert.strictEqual(staleHb._tag, "Error");
            if (staleHb._tag === "Error") {
              assert.strictEqual(staleHb.status, 409);
              assert.strictEqual(staleHb.code, "stale_fence");
            }

            const stalePut = yield* workerHttp.putCheckpointBundle({
              checkpointId: FactoryCheckpointId.make("ckpt:stale-upload"),
              authorizationHeader: `Bearer ${mac1.enrollmentToken}`,
              workerIdHeader: "mac-1",
              leaseFenceHeader: String(lease1.fenceToken),
              body: new TextEncoder().encode(
                JSON.stringify({
                  projectId: PROJECT_ALPHA,
                  requestId,
                  runId,
                  stepId,
                  attemptId: attempt1,
                  sourceCommit: baseCommit,
                  dependencyLockHash: captured.dependencyLockHash,
                  uncommittedDiffText: "",
                  intentRevision: 0,
                  turnSummary: "stale upload",
                  openWaits: [],
                }),
              ),
            });
            assert.strictEqual(stalePut._tag, "Error");
            if (stalePut._tag === "Error") {
              assert.strictEqual(stalePut.status, 409);
              assert.strictEqual(stalePut.code, "stale_fence");
            }

            // Active mac-2 worker can download checkpoint bundle over HTTP using its active lease token.
            const bundleRes = yield* workerHttp.getCheckpointBundle({
              checkpointId: ckptId,
              authorizationHeader: `Bearer ${mac2.enrollmentToken}`,
              workerIdHeader: "mac-2",
              leaseTokenHeader: `${lease2.leaseId}:${lease2.fenceToken}`,
            });
            assert.strictEqual(bundleRes._tag, "Bytes");
            if (bundleRes._tag === "Bytes") {
              assert.strictEqual(bundleRes.status, 200);
              assert.strictEqual(sha256Bytes(bundleRes.bytes), savedCkpt.uncommittedDiffSha256);
            }
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "4. revokes mac-1 -> HTTP check-in returns 403 worker_revoked, leases & credentials refused, reachable wipe recorded",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-e2e-revoke-" });
          const nowMs = 1_700_000_000_000;

          const layer = makeC1IntegrationLayer({ stateDir: tmpRoot, now: () => nowMs });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const registry = yield* WorkerRegistryPort;
            const leases = yield* LeasePort;
            const rpc = yield* C1RpcGateway;
            const workerHttp = yield* C1WorkerHttpGateway;
            const agent = yield* WorkerAgent.WorkerAgent;
            const roleStore = yield* ProjectRoleStore.ProjectRoleStore;

            yield* roleStore.registerPrincipal({
              subject: OPERATOR_SESSION.subject,
              actorId: SteeringAuthorId.make("op:fleet"),
              displayName: "Fleet Operator",
              globalOperator: true,
            });

            // Enroll mac-1 via WorkerAgent (which probes isolation and enrolls in live SQLite).
            const enrolled = yield* agent.enroll({
              workerId: WorkerId.make("mac-1"),
              hostName: "mac-1.local",
              os: "macos",
              allowedProjectIds: [PROJECT_ALPHA],
              capabilities: ["os.macos", "ios.simulator", "node.build"],
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 1,
            });
            assert.strictEqual(enrolled.worker.status, "active");

            // Also obtain an active short-lived token before revocation to verify HTTP 403 worker_revoked.
            const cred = yield* registry.issueShortLivedCredential({
              workerId: WorkerId.make("mac-1"),
              projectId: PROJECT_ALPHA,
              ttlMs: 60_000,
              nowMs,
            });

            // Acquire a lease on mac-1 so revokeWorker revokes active leases too.
            yield* agent.acquireLease({
              projectId: PROJECT_ALPHA,
              requestId: FactoryRequestId.make("req:revoke-1"),
              runId: FactoryRunId.make("run:revoke-1"),
              stepId: FactoryStepId.make("step:revoke-1"),
              attemptId: FactoryAttemptId.make("att:revoke-1"),
              slotId: SlotId.make("mac-1:headless:1"),
              poolKind: "headless",
              emitterId: FactoryEmitterId.make("runner:mac-1"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 30_000,
            });

            // Operator revokes mac-1 via C1RpcGateway.
            const revoked = yield* rpc.revokeWorker(
              {
                workerId: WorkerId.make("mac-1"),
                reason: TrimmedNonEmptyString.make("laptop lost in transit"),
              },
              OPERATOR_SESSION,
            );
            assert.strictEqual(revoked.worker.status, "revoked");
            assert.strictEqual(revoked.revokedLeasesCount, 1);
            assert.isTrue(revoked.wipeRequested);

            // HTTP check-in with previously valid token returns 403 worker_revoked!
            const checkInHttp = yield* workerHttp.workerCheckIn({
              workerId: WorkerId.make("mac-1"),
              authorizationHeader: `Bearer ${cred.token}`,
              body: { checkedInAtMs: nowMs + 1_000 },
            });
            assert.strictEqual(checkInHttp._tag, "Error");
            if (checkInHttp._tag === "Error") {
              assert.strictEqual(checkInHttp.status, 403);
              assert.strictEqual(checkInHttp.code, "worker_revoked");
            }

            // New lease acquisition is refused with worker_revoked.
            const leaseErr = yield* Effect.flip(
              leases.acquire({
                workerId: WorkerId.make("mac-1"),
                projectId: PROJECT_ALPHA,
                requestId: FactoryRequestId.make("req:after-revoke"),
                runId: FactoryRunId.make("run:after-revoke"),
                stepId: FactoryStepId.make("step:after-revoke"),
                attemptId: FactoryAttemptId.make("att:after-revoke"),
                slotId: SlotId.make("mac-1:headless:1"),
                poolKind: "headless",
                emitterId: FactoryEmitterId.make("runner:mac-1"),
                emitterEpoch: FactoryEmitterEpoch.make(2),
                ttlMs: 30_000,
                nowMs: nowMs + 1_000,
              }),
            );
            assert.strictEqual(leaseErr.reason, "worker_revoked");

            // New short-lived credential minting is refused with worker_revoked.
            const credErr = yield* Effect.flip(
              registry.issueShortLivedCredential({
                workerId: WorkerId.make("mac-1"),
                projectId: PROJECT_ALPHA,
                ttlMs: 60_000,
                nowMs: nowMs + 1_000,
              }),
            );
            assert.strictEqual(credErr.reason, "worker_revoked");

            // Reachable worker checks in -> detects revocation and records verified wipe in SQLite!
            const agentCheckIn = yield* agent.checkIn();
            assert.isTrue(agentCheckIn.revoked);
            assert.isNotNull(agentCheckIn.wipeExecuted);
            assert.isTrue(agentCheckIn.wipeExecuted!.verifiedClean);

            const sql = yield* SqlClient.SqlClient;
            const [wipeRow] = yield* sql<{
              readonly wipe_confirmed_at_ms: number | null;
              readonly wipe_verified_clean: number | null;
            }>`
              SELECT wipe_confirmed_at_ms, wipe_verified_clean
              FROM factory_fleet_revocations
              WHERE worker_id = 'mac-1'
            `;
            assert.isNotNull(wipeRow?.wipe_confirmed_at_ms);
            assert.strictEqual(wipeRow?.wipe_verified_clean, 1);
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "5. enforces multi-PM ACL across ProjectRoleStore, ProjectAccessGuard, C1RpcGateway, and SteeringIdentity.layerFromProjectRoles with 0 cross-project reads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-e2e-acl-" });
          const nowMs = 1_700_000_000_000;

          const layer = makeC1IntegrationLayer({ stateDir: tmpRoot, now: () => nowMs });
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
            const guard = yield* ProjectAccessGuard.ProjectAccessGuard;
            const rpc = yield* C1RpcGateway;
            const scheduler = yield* SchedulerPort;
            const checkpoints = yield* CheckpointPort;
            const leases = yield* LeasePort;

            const aliceId = SteeringAuthorId.make("pm-alice");
            const bobId = SteeringAuthorId.make("pm-bob");
            const opId = SteeringAuthorId.make("op-admin");

            yield* roleStore.registerPrincipal({
              subject: OPERATOR_SESSION.subject,
              actorId: opId,
              displayName: "Operator",
              globalOperator: true,
            });
            yield* roleStore.registerPrincipal({
              subject: ALICE_SESSION.subject,
              actorId: aliceId,
              displayName: "PM Alice",
            });
            yield* roleStore.registerPrincipal({
              subject: BOB_SESSION.subject,
              actorId: bobId,
              displayName: "PM Bob",
            });

            yield* rpc.setProjectRole(
              { projectId: PROJECT_ALPHA, actorId: aliceId, role: "pm" },
              OPERATOR_SESSION,
            );
            yield* rpc.setProjectRole(
              { projectId: PROJECT_BETA, actorId: bobId, role: "pm" },
              OPERATOR_SESSION,
            );

            const reqAlpha = FactoryRequestId.make("req:alpha-1");
            const reqBeta = FactoryRequestId.make("req:beta-1");
            yield* roleStore.bindRequestProject(reqAlpha, PROJECT_ALPHA);
            yield* roleStore.bindRequestProject(reqBeta, PROJECT_BETA);

            // Enroll workers & seed placement, leases, and checkpoints for both projects.
            const alpha = yield* rpc.enrollWorker(
              {
                workerId: WorkerId.make("mac-alpha"),
                hostName: TrimmedNonEmptyString.make("mac-alpha.local"),
                os: "macos",
                allowedProjectIds: [PROJECT_ALPHA],
                capabilities: ["os.macos", "node.build"],
                interactiveSlotsTotal: 1,
                headlessSlotsTotal: 1,
              },
              OPERATOR_SESSION,
            );
            const beta = yield* rpc.enrollWorker(
              {
                workerId: WorkerId.make("mac-beta"),
                hostName: TrimmedNonEmptyString.make("mac-beta.local"),
                os: "macos",
                allowedProjectIds: [PROJECT_BETA],
                capabilities: ["os.macos", "node.build"],
                interactiveSlotsTotal: 1,
                headlessSlotsTotal: 1,
              },
              OPERATOR_SESSION,
            );

            const registry = yield* WorkerRegistryPort;
            for (const enrolled of [alpha, beta]) {
              yield* registry.checkIn({
                workerId: enrolled.worker.workerId,
                bearerToken: enrolled.enrollmentToken,
              });
            }

            const slotAlpha = yield* scheduler.requestSlot({
              requestId: reqAlpha,
              runId: FactoryRunId.make("run:alpha-1"),
              stepId: FactoryStepId.make("step:alpha-1"),
              projectId: PROJECT_ALPHA,
              requiredPool: "headless",
              requiredCapabilities: ["os.macos", "node.build"],
              nowMs,
            });
            const slotBeta = yield* scheduler.requestSlot({
              requestId: reqBeta,
              runId: FactoryRunId.make("run:beta-1"),
              stepId: FactoryStepId.make("step:beta-1"),
              projectId: PROJECT_BETA,
              requiredPool: "headless",
              requiredCapabilities: ["os.macos", "node.build"],
              nowMs,
            });
            assert.strictEqual(slotAlpha._tag, "Assigned");
            assert.strictEqual(slotBeta._tag, "Assigned");

            const leaseAlpha = yield* leases.acquire({
              workerId: WorkerId.make("mac-alpha"),
              projectId: PROJECT_ALPHA,
              requestId: reqAlpha,
              runId: FactoryRunId.make("run:alpha-1"),
              stepId: FactoryStepId.make("step:alpha-1"),
              attemptId: FactoryAttemptId.make("att:alpha-1"),
              slotId: SlotId.make("mac-alpha:headless:1"),
              poolKind: "headless",
              emitterId: FactoryEmitterId.make("runner:mac-alpha"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 60_000,
              nowMs,
            });
            const leaseBeta = yield* leases.acquire({
              workerId: WorkerId.make("mac-beta"),
              projectId: PROJECT_BETA,
              requestId: reqBeta,
              runId: FactoryRunId.make("run:beta-1"),
              stepId: FactoryStepId.make("step:beta-1"),
              attemptId: FactoryAttemptId.make("att:beta-1"),
              slotId: SlotId.make("mac-beta:headless:1"),
              poolKind: "headless",
              emitterId: FactoryEmitterId.make("runner:mac-beta"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 60_000,
              nowMs,
            });

            const ckptAlpha = yield* checkpoints.save({
              checkpointId: FactoryCheckpointId.make("ckpt:alpha-1"),
              projectId: PROJECT_ALPHA,
              requestId: reqAlpha,
              runId: FactoryRunId.make("run:alpha-1"),
              stepId: FactoryStepId.make("step:alpha-1"),
              attemptId: FactoryAttemptId.make("att:alpha-1"),
              sourceWorkerId: WorkerId.make("mac-alpha"),
              leaseFence: leaseAlpha.fenceToken,
              sourceCommit: "a".repeat(40),
              dependencyLockHash: "1".repeat(64),
              uncommittedDiffBytes: new Uint8Array(0),
              intentRevision: FactoryIntentRevision.make(0),
              turnSummary: "Alpha checkpoint",
              openWaits: [],
            });
            const ckptBeta = yield* checkpoints.save({
              checkpointId: FactoryCheckpointId.make("ckpt:beta-1"),
              projectId: PROJECT_BETA,
              requestId: reqBeta,
              runId: FactoryRunId.make("run:beta-1"),
              stepId: FactoryStepId.make("step:beta-1"),
              attemptId: FactoryAttemptId.make("att:beta-1"),
              sourceWorkerId: WorkerId.make("mac-beta"),
              leaseFence: leaseBeta.fenceToken,
              sourceCommit: "b".repeat(40),
              dependencyLockHash: "2".repeat(64),
              uncommittedDiffBytes: new Uint8Array(0),
              intentRevision: FactoryIntentRevision.make(0),
              turnSummary: "Beta checkpoint",
              openWaits: [],
            });

            // 1. ProjectAccessGuard: Alice sees ONLY alpha; Bob sees ONLY beta (0 cross-project reads).
            const allRequests = [{ requestId: reqAlpha }, { requestId: reqBeta }];
            const aliceVisible = yield* guard.filterVisibleRequests(ALICE_SESSION, allRequests);
            const bobVisible = yield* guard.filterVisibleRequests(BOB_SESSION, allRequests);
            assert.deepStrictEqual(
              aliceVisible.map((item) => item.requestId),
              [reqAlpha],
            );
            assert.deepStrictEqual(
              bobVisible.map((item) => item.requestId),
              [reqBeta],
            );

            assert.strictEqual(
              (yield* Effect.flip(
                guard.assertArtifactAccess(ALICE_SESSION, {
                  requestId: reqBeta,
                  projectId: PROJECT_BETA,
                }),
              )).reason,
              "not_permitted",
            );
            assert.strictEqual(
              (yield* Effect.flip(
                guard.assertSnapshotAccess(BOB_SESSION, {
                  requestId: reqAlpha,
                  projectId: PROJECT_ALPHA,
                }),
              )).reason,
              "not_permitted",
            );

            // 2. C1RpcGateway: Alice cannot read Bob's project workers, leases, placement, checkpoints, or members.
            const aliceWorkers = yield* rpc.listWorkers(
              { projectId: PROJECT_ALPHA },
              ALICE_SESSION,
            );
            assert.deepStrictEqual(
              aliceWorkers.workers.map((w) => w.workerId),
              ["mac-alpha"],
            );
            assert.strictEqual(
              (yield* Effect.flip(rpc.listWorkers({ projectId: PROJECT_BETA }, ALICE_SESSION)))
                .reason,
              "not_permitted",
            );

            const aliceLeases = yield* rpc.listLeases({}, ALICE_SESSION);
            assert.deepStrictEqual(
              aliceLeases.leases.map((l) => l.projectId),
              [PROJECT_ALPHA],
            );
            assert.strictEqual(
              (yield* Effect.flip(rpc.listLeases({ projectId: PROJECT_BETA }, ALICE_SESSION)))
                .reason,
              "not_permitted",
            );

            assert.strictEqual(
              (yield* Effect.flip(rpc.getRequestPlacement({ requestId: reqBeta }, ALICE_SESSION)))
                .reason,
              "not_permitted",
            );
            assert.strictEqual(
              (yield* Effect.flip(
                rpc.getCheckpoint({ checkpointId: ckptBeta.checkpointId }, ALICE_SESSION),
              )).reason,
              "not_permitted",
            );
            assert.strictEqual(
              (yield* Effect.flip(
                rpc.listCheckpointsForRequest({ requestId: reqAlpha }, BOB_SESSION),
              )).reason,
              "not_permitted",
            );
            assert.strictEqual(
              (yield* Effect.flip(
                rpc.listProjectMembers({ projectId: PROJECT_ALPHA }, BOB_SESSION),
              )).reason,
              "not_permitted",
            );

            // Own-project reads succeed cleanly for both PMs.
            const aliceCkpt = yield* rpc.getCheckpoint(
              { checkpointId: ckptAlpha.checkpointId },
              ALICE_SESSION,
            );
            assert.strictEqual(aliceCkpt.checkpoint.projectId, PROJECT_ALPHA);
            const bobPlacement = yield* rpc.getRequestPlacement(
              { requestId: reqBeta },
              BOB_SESSION,
            );
            assert.strictEqual(bobPlacement.placement?.activeWorkerId, "mac-beta");

            // Non-operator PM cannot mutate fleet workers.
            assert.strictEqual(
              (yield* Effect.flip(
                rpc.drainWorker({ workerId: WorkerId.make("mac-alpha") }, ALICE_SESSION),
              )).reason,
              "operator_required",
            );

            // 3. SteeringIdentity.layerFromProjectRoles resolves each PM and project request cleanly.
            const rolePort = yield* ProjectRolePort;
            const identityLayer = SteeringIdentity.layerFromProjectRoles({
              resolvePrincipalSync: roleStore.resolvePrincipalSync,
              resolveProjectOwnerSync: roleStore.resolveProjectOwnerSync,
              resolveRequestPmSync: roleStore.resolveRequestPmSync,
              resolveControlRoleSync: roleStore.resolveControlRoleSync,
            }).pipe(Layer.provide(Layer.succeed(ProjectRolePort, rolePort)));

            yield* Effect.gen(function* () {
              const identity = yield* SteeringIdentity.SteeringIdentity;
              assert.strictEqual(identity.actorOf(ALICE_SESSION), aliceId);
              assert.strictEqual(identity.actorOf(BOB_SESSION), bobId);
              assert.strictEqual(identity.actorOf(OPERATOR_SESSION), opId);
              assert.strictEqual(identity.requestPm(reqAlpha), aliceId);
              assert.strictEqual(identity.requestPm(reqBeta), bobId);
              assert.isNull(identity.controlRoleOf(aliceId));
              assert.isNull(identity.controlRoleOf(bobId));
              assert.strictEqual(identity.controlRoleOf(opId), "owner");
            }).pipe(Effect.provide(identityLayer));
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

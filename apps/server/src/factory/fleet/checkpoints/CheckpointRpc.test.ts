// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes SHA-256 fixture digests in unit tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../../config.ts";
import { makeFakeProjectRoleStore } from "../fakes/FakeFleetPorts.ts";
import { CheckpointPort } from "./CheckpointPort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { runCheckpointMigrations } from "./CheckpointMigrations.ts";
import * as CheckpointRpc from "./CheckpointRpc.ts";
import * as CheckpointStore from "./CheckpointStore.ts";

const sha256 = (text: string) =>
  NodeCrypto.createHash("sha256").update(new TextEncoder().encode(text)).digest("hex");

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const PROJECT_BETA = ProjectId.make("proj:beta");
const REQ_ALPHA = FactoryRequestId.make("req:alpha-1");
const REQ_BETA = FactoryRequestId.make("req:beta-1");
const RUN_1 = FactoryRunId.make("run:1");
const STEP_1 = FactoryStepId.make("step:1");
const ATT_1 = FactoryAttemptId.make("att:1");
const REV_1 = FactoryIntentRevision.make(1);

const ALICE = SteeringAuthorId.make("pm-alice");
const BOB = SteeringAuthorId.make("pm-bob");
const ALICE_SESSION = { subject: ALICE, scopes: [AuthOrchestrationReadScope] };
const BOB_SESSION = { subject: BOB, scopes: [AuthOrchestrationReadScope] };
const MCP_SESSION = { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationReadScope] };

const makeRpcTestEnv = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeRoles = makeFakeProjectRoleStore();
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-c1-ckpt-rpc-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const storeLayer = CheckpointStore.liveLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(sqlite, configLayer)),
  );
  const rpcLayer = CheckpointRpc.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(storeLayer, Layer.succeed(ProjectRolePort, fakeRoles.service)),
    ),
  );
  return { fakeRoles, layer: rpcLayer };
};

describe("CheckpointRpc", () => {
  it.effect(
    "serves listForRequest and getCheckpoint with bundlePath and enforces multi-PM project isolation",
    () => {
      const env = makeRpcTestEnv();
      return Effect.gen(function* () {
        yield* runCheckpointMigrations();
        const checkpoints = yield* CheckpointPort;
        const roles = yield* ProjectRolePort;
        const rpc = yield* CheckpointRpc.CheckpointRpc;

        env.fakeRoles.registerPrincipal({
          subject: ALICE,
          actorId: ALICE,
          displayName: "Alice PM",
        });
        env.fakeRoles.registerPrincipal({ subject: BOB, actorId: BOB, displayName: "Bob PM" });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: ALICE, role: "pm" });
        yield* roles.setRole({ projectId: PROJECT_BETA, actorId: BOB, role: "pm" });
        yield* roles.bindRequestProject(REQ_ALPHA, PROJECT_ALPHA);
        yield* roles.bindRequestProject(REQ_BETA, PROJECT_BETA);

        const ckptAlpha = yield* checkpoints.save({
          checkpointId: FactoryCheckpointId.make("ckpt:alpha/1"),
          projectId: PROJECT_ALPHA,
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          sourceWorkerId: WorkerId.make("mac-runner-01"),
          leaseFence: FactoryLeaseFence.make(1),
          sourceCommit: "111122223333",
          dependencyLockHash: sha256("lock-alpha"),
          uncommittedDiffBytes: new TextEncoder().encode("+export const a = 1;\n"),
          intentRevision: REV_1,
          turnSummary: "Alpha checkpoint",
          openWaits: [],
        });

        const ckptBeta = yield* checkpoints.save({
          checkpointId: FactoryCheckpointId.make("ckpt:beta-1"),
          projectId: PROJECT_BETA,
          requestId: REQ_BETA,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          sourceWorkerId: WorkerId.make("mac-runner-02"),
          leaseFence: FactoryLeaseFence.make(1),
          sourceCommit: "444455556666",
          dependencyLockHash: sha256("lock-beta"),
          uncommittedDiffBytes: new TextEncoder().encode("+export const b = 2;\n"),
          intentRevision: REV_1,
          turnSummary: "Beta checkpoint",
          openWaits: [],
        });

        // Alice lists and gets Alpha checkpoint cleanly with encoded bundlePath.
        const alphaList = yield* rpc.listForRequest({ requestId: REQ_ALPHA }, ALICE_SESSION);
        assert.strictEqual(alphaList.checkpoints.length, 1);
        assert.strictEqual(alphaList.checkpoints[0]?.checkpointId, ckptAlpha.checkpointId);

        const alphaGet = yield* rpc.getCheckpoint(
          { checkpointId: ckptAlpha.checkpointId },
          ALICE_SESSION,
        );
        assert.strictEqual(alphaGet.checkpoint.checkpointId, ckptAlpha.checkpointId);
        assert.strictEqual(
          alphaGet.bundlePath,
          `/api/factory/fleet/checkpoints/${encodeURIComponent(ckptAlpha.checkpointId)}/bundle`,
        );

        // Alice CANNOT list or get Bob's Beta checkpoints.
        const deniedList = yield* Effect.flip(
          rpc.listForRequest({ requestId: REQ_BETA }, ALICE_SESSION),
        );
        assert.strictEqual(deniedList.reason, "not_permitted");

        const deniedGet = yield* Effect.flip(
          rpc.getCheckpoint({ checkpointId: ckptBeta.checkpointId }, ALICE_SESSION),
        );
        assert.strictEqual(deniedGet.reason, "not_permitted");

        // Bob can read his own checkpoint.
        const bobGet = yield* rpc.getCheckpoint(
          { checkpointId: ckptBeta.checkpointId },
          BOB_SESSION,
        );
        assert.strictEqual(bobGet.checkpoint.checkpointId, ckptBeta.checkpointId);

        // Simulate an inconsistent historical manifest under a different request binding.
        yield* roles.bindRequestProject(REQ_BETA, PROJECT_ALPHA);
        const mismatchedList = yield* rpc.listForRequest({ requestId: REQ_BETA }, ALICE_SESSION);
        assert.deepStrictEqual(mismatchedList.checkpoints, []);
        assert.strictEqual(
          (yield* Effect.flip(rpc.listForRequest({ requestId: REQ_BETA }, BOB_SESSION))).reason,
          "not_permitted",
        );
        for (const session of [ALICE_SESSION, BOB_SESSION]) {
          assert.strictEqual(
            (yield* Effect.flip(
              rpc.getCheckpoint({ checkpointId: ckptBeta.checkpointId }, session),
            )).reason,
            "not_permitted",
          );
        }

        // Missing checkpoint returns not_found.
        const notFound = yield* Effect.flip(
          rpc.getCheckpoint(
            { checkpointId: FactoryCheckpointId.make("ckpt:missing") },
            ALICE_SESSION,
          ),
        );
        assert.strictEqual(notFound.reason, "not_found");

        // MCP client session is rejected.
        const mcpDenied = yield* Effect.flip(
          rpc.listForRequest({ requestId: REQ_ALPHA }, MCP_SESSION),
        );
        assert.strictEqual(mcpDenied.reason, "not_permitted");
      }).pipe(Effect.provide(env.layer));
    },
  );
});

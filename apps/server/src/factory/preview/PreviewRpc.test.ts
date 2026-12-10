import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type PreviewPublishInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { makeFakeOutboundSenderRegistry, makeFakeVerdictPort } from "../b2/fakes/FakeB2Ports.ts";
import type { B2RpcSession } from "../b2/ports/B2Gateways.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import { makeLoopbackEasTransport, registerEasPreviewSenders } from "./EasPreviewSender.ts";
import { layer as nativeChangeDetectorLayer } from "./NativeChangeDetector.ts";
import { runFactoryPreviewMigrations } from "./PreviewMigrations.ts";
import { layerWith as previewPublisherLayerWith } from "./PreviewPublisherService.ts";
import * as PreviewRpc from "./PreviewRpc.ts";
import * as PreviewStore from "./PreviewStore.ts";
import { makeLoopbackWebPreviewTransport, registerWebPreviewSender } from "./WebPreviewSender.ts";

const requestId = FactoryRequestId.make("req:rpc-1");
const runId = FactoryRunId.make("run:rpc-1");
const stepId = FactoryStepId.make("step:rpc-preview");
const attemptId = FactoryAttemptId.make("attempt:rpc-1");
const pm = SteeringAuthorId.make("environment-owner");

const operateSession: B2RpcSession = {
  subject: "operator-1",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const readOnlySession: B2RpcSession = {
  subject: "viewer-1",
  scopes: [AuthOrchestrationReadScope],
};
const mcpSession: B2RpcSession = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

function makeRpcTestLayer() {
  const registry = makeFakeOutboundSenderRegistry();
  const web = makeLoopbackWebPreviewTransport({ defaultTtlMs: 60_000 });
  const eas = makeLoopbackEasTransport({ defaultTtlMs: 60_000 });
  const verdicts = makeFakeVerdictPort({ projectOwner: pm });

  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(
    Effect.all([runFactorySteeringMigrations(), runFactoryPreviewMigrations()]),
  ).pipe(Layer.provideMerge(sqlite));

  const registryLayer = Layer.succeed(OutboundSenderRegistryPort, registry);
  const senderLayer = Layer.succeed(OutboundEffectSender.OutboundEffectSender, registry.sender);
  const coordinatorLayer = FakeSteeringCoordinator.layer({
    step: { _tag: "Active", currentAttemptId: attemptId },
    pm,
    attempt: { requestId, stepId, intentRevision: FactoryIntentRevision.make(0) },
  });

  const dispatcherLayer = OutboundDispatcher.layerWith({
    sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
  }).pipe(
    Layer.provideMerge(senderLayer),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(coordinatorLayer),
    Layer.provideMerge(migrations),
  );

  const registerSenders = Layer.effectDiscard(
    Effect.all([registerWebPreviewSender(web.transport), registerEasPreviewSenders(eas.transport)]),
  ).pipe(Layer.provideMerge(registryLayer));

  const publisherLayer = previewPublisherLayerWith({ enforceAcceptance: false }).pipe(
    Layer.provideMerge(PreviewStore.layer.pipe(Layer.provideMerge(migrations))),
    Layer.provideMerge(dispatcherLayer),
    Layer.provideMerge(registerSenders),
    Layer.provideMerge(Layer.succeed(VerdictPort, verdicts)),
    Layer.provideMerge(nativeChangeDetectorLayer),
  );

  const rpcLayer = PreviewRpc.layer.pipe(
    Layer.provideMerge(publisherLayer),
    Layer.provideMerge(SteeringIdentity.layer),
  );

  return { rpcLayer, eas };
}

const samplePublishInput = (
  targetKind: PreviewPublishInput["targetKind"] = "web_preview",
): PreviewPublishInput => ({
  requestId,
  runId,
  stepId,
  attemptId,
  fence: {
    leaseFence: FactoryLeaseFence.make(1),
    emitterId: FactoryEmitterId.make("runner:1"),
    emitterEpoch: FactoryEmitterEpoch.make(1),
    turnEpoch: FactoryTurnEpoch.make(1),
  },
  targetKind,
  testedHead: TrimmedNonEmptyString.make("abcdef123456"),
  buildId: TrimmedNonEmptyString.make(`build:${targetKind}`),
  binaryProvenance:
    targetKind === "web_preview"
      ? {
          environment: "web",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: TrimmedNonEmptyString.make("build:web_preview"),
        }
      : {
          environment: "simulator",
          runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
          nativeFingerprint: TrimmedNonEmptyString.make("fp-1"),
          verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-rpc-1"),
        },
});

it.effect("enforces auth scopes and handles publish, listByRequest, and reconcile RPCs", () => {
  const { rpcLayer, eas } = makeRpcTestLayer();
  return Effect.gen(function* () {
    const rpc = yield* PreviewRpc.PreviewRpc;

    // Read-only and MCP agent sessions cannot publish.
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(rpc.publish(samplePublishInput(), readOnlySession))),
    );
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(rpc.publish(samplePublishInput(), mcpSession))),
    );

    // Operator session publishes web preview cleanly.
    const published = yield* rpc.publish(samplePublishInput("web_preview"), operateSession);
    assert.strictEqual(published.card.state, "ready");

    // Read-only session CAN listByRequest.
    const listed = yield* rpc.listByRequest({ requestId }, readOnlySession);
    assert.strictEqual(listed.cards.length, 1);
    assert.strictEqual(listed.cards[0]?.cardId, published.card.cardId);

    // Ambiguous EAS submission -> reconcile settles it through RPC.
    eas.setFailureMode("timeout_after_accept");
    const ambig = yield* rpc.publish(samplePublishInput("ios_device_build"), operateSession);
    assert.strictEqual(ambig.card.state, "submission_ambiguous");

    // Read-only session cannot reconcile.
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(rpc.reconcile({ cardId: ambig.card.cardId }, readOnlySession)),
      ),
    );

    const settled = yield* rpc.reconcile({ cardId: ambig.card.cardId }, operateSession);
    assert.isTrue(settled.reconciled);
    assert.strictEqual(settled.card.state, "ready");
  }).pipe(Effect.provide(rpcLayer));
});

it.effect(
  "R2-S1-03: PreviewRpc enforces per-project access on listByRequest, publish, and reconcile",
  () => {
    const { rpcLayer, eas } = makeRpcTestLayer();
    const roleSqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const roleLayer = Layer.effectDiscard(runRolesMigrations()).pipe(
      Layer.provideMerge(ProjectRoleStore.layer),
      Layer.provideMerge(roleSqlite),
    );
    const fullLayer = Layer.mergeAll(rpcLayer, roleLayer);

    return Effect.gen(function* () {
      const rpc = yield* PreviewRpc.PreviewRpc;
      const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
      const rolePort = yield* ProjectRolePort;

      const projectA = ProjectId.make("project-alpha");
      const projectB = ProjectId.make("project-beta");
      const pmAlpha = SteeringAuthorId.make("pm-alpha");
      const pmBeta = SteeringAuthorId.make("pm-beta");

      yield* roleStore.registerPrincipal({
        subject: "user:pm-alpha",
        actorId: pmAlpha,
        displayName: "PM Alpha",
      });
      yield* roleStore.registerPrincipal({
        subject: "user:pm-beta",
        actorId: pmBeta,
        displayName: "PM Beta",
      });
      yield* rolePort.setRole({ projectId: projectA, actorId: pmAlpha, role: "pm" });
      yield* rolePort.setRole({ projectId: projectB, actorId: pmBeta, role: "pm" });
      yield* rolePort.bindRequestProject(requestId, projectA);

      const alphaSession: B2RpcSession = {
        subject: "user:pm-alpha",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const betaSession: B2RpcSession = {
        subject: "user:pm-beta",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const unmappedSession: B2RpcSession = {
        subject: "user:stranger",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      // Unmapped session and project-beta PM cannot list or publish project-alpha previews.
      const unmappedListErr = yield* Effect.flip(rpc.listByRequest({ requestId }, unmappedSession));
      assert.strictEqual(unmappedListErr.reason, "not_permitted");

      const betaListErr = yield* Effect.flip(rpc.listByRequest({ requestId }, betaSession));
      assert.strictEqual(betaListErr.reason, "not_permitted");

      const betaPublishErr = yield* Effect.flip(
        rpc.publish(samplePublishInput("web_preview"), betaSession),
      );
      assert.strictEqual(betaPublishErr.reason, "not_permitted");

      // Project-alpha PM CAN publish and list.
      eas.setFailureMode("timeout_after_accept");
      const ambig = yield* rpc.publish(samplePublishInput("ios_device_build"), alphaSession);
      assert.strictEqual(ambig.card.state, "submission_ambiguous");

      const alphaListed = yield* rpc.listByRequest({ requestId }, alphaSession);
      assert.strictEqual(alphaListed.cards.length, 1);

      // Project-beta PM CANNOT reconcile project-alpha's card.
      const betaReconcileErr = yield* Effect.flip(
        rpc.reconcile({ cardId: ambig.card.cardId }, betaSession),
      );
      assert.strictEqual(betaReconcileErr.reason, "not_permitted");

      // Project-alpha PM CAN reconcile it.
      const settled = yield* rpc.reconcile({ cardId: ambig.card.cardId }, alphaSession);
      assert.isTrue(settled.reconciled);
      assert.strictEqual(settled.card.state, "ready");
    }).pipe(Effect.provide(fullLayer));
  },
);

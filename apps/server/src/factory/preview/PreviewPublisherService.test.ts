// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 fixture digests for acceptance tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  ArtifactId,
  CriterionId,
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type PreviewPublishInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeFakeArtifactStore,
  makeFakeOutboundSenderRegistry,
  makeFakeVerdictPort,
} from "../b2/fakes/FakeB2Ports.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import {
  computeEasReadbackKey,
  makeLoopbackEasTransport,
  registerEasPreviewSenders,
  type LoopbackEasTransportHandle,
} from "./EasPreviewSender.ts";
import {
  computeNativeFingerprint,
  layer as nativeChangeDetectorLayer,
  type NativeFingerprintInputs,
} from "./NativeChangeDetector.ts";
import { runFactoryPreviewMigrations } from "./PreviewMigrations.ts";
import {
  layer as previewPublisherLayer,
  layerWith as previewPublisherLayerWith,
  PreviewPublisherService,
  validateBinaryProvenanceSeparation,
} from "./PreviewPublisherService.ts";
import * as PreviewStore from "./PreviewStore.ts";
import {
  makeLoopbackWebPreviewTransport,
  registerWebPreviewSender,
  type LoopbackWebPreviewTransportHandle,
} from "./WebPreviewSender.ts";

const requestId = FactoryRequestId.make("req:preview-1");
const runId = FactoryRunId.make("run:preview-1");
const stepId = FactoryStepId.make("step:preview");
const attemptId = FactoryAttemptId.make("attempt:preview-1");
const pm = SteeringAuthorId.make("environment-owner");

const baseFence = {
  leaseFence: FactoryLeaseFence.make(1),
  emitterId: FactoryEmitterId.make("runner:1"),
  emitterEpoch: FactoryEmitterEpoch.make(1),
  turnEpoch: FactoryTurnEpoch.make(1),
};

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

function makeHarness(options?: {
  readonly webTtlMs?: number;
  readonly easTtlMs?: number;
  readonly enforceAcceptance?: boolean;
}) {
  const registry = makeFakeOutboundSenderRegistry();
  const artifacts = makeFakeArtifactStore();
  const verdicts = makeFakeVerdictPort({ artifacts, projectOwner: pm });
  const web: LoopbackWebPreviewTransportHandle = makeLoopbackWebPreviewTransport({
    baseUrl: "http://127.0.0.1:4173",
    defaultTtlMs: options?.webTtlMs ?? 60_000,
  });
  const eas: LoopbackEasTransportHandle = makeLoopbackEasTransport({
    baseUrl: "https://expo.dev/accounts/demo/projects/app",
    defaultTtlMs: options?.easTtlMs ?? 3_600_000,
  });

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

  const previewStoreLayer = PreviewStore.layer.pipe(Layer.provideMerge(migrations));
  const verdictLayer = Layer.succeed(VerdictPort, verdicts);

  const registerSenders = Layer.effectDiscard(
    Effect.all([registerWebPreviewSender(web.transport), registerEasPreviewSenders(eas.transport)]),
  ).pipe(Layer.provideMerge(registryLayer));

  const serviceLayer = (
    options?.enforceAcceptance === true
      ? previewPublisherLayer
      : previewPublisherLayerWith({ enforceAcceptance: false })
  ).pipe(
    Layer.provideMerge(previewStoreLayer),
    Layer.provideMerge(dispatcherLayer),
    Layer.provideMerge(registerSenders),
    Layer.provideMerge(verdictLayer),
    Layer.provideMerge(nativeChangeDetectorLayer),
  );

  return { layer: serviceLayer, web, eas, verdicts, artifacts };
}

it("rejects binary provenance conflation between simulator and installable device binaries", () => {
  const conflatedSimAsDevice = validateBinaryProvenanceSeparation("ios_simulator_build", {
    environment: "simulator",
    runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
    nativeFingerprint: TrimmedNonEmptyString.make("fp-1"),
    verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-bin-1"),
    installableBinaryId: TrimmedNonEmptyString.make("sim-bin-1"),
  });
  assert.isNotNull(conflatedSimAsDevice);

  const conflatedDeviceSameAsSim = validateBinaryProvenanceSeparation("ios_device_build", {
    environment: "simulator",
    runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
    nativeFingerprint: TrimmedNonEmptyString.make("fp-1"),
    verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-bin-1"),
    installableBinaryId: TrimmedNonEmptyString.make("sim-bin-1"),
  });
  assert.isNotNull(conflatedDeviceSameAsSim);

  const separated = validateBinaryProvenanceSeparation("ios_device_build", {
    environment: "device",
    runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
    nativeFingerprint: TrimmedNonEmptyString.make("fp-1"),
    verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-bin-1"),
    installableBinaryId: TrimmedNonEmptyString.make("eas-device-bin-2"),
  });
  assert.isNull(separated);
});

it.effect(
  "publishes web preview via OutboundDispatcher and transitions visibly to link_expired",
  () => {
    const harness = makeHarness({ webTtlMs: 30_000 });
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      yield* TestClock.adjust(Duration.millis(1_000_000));

      const input: PreviewPublishInput = {
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "web_preview",
        testedHead: TrimmedNonEmptyString.make("abc1234567890"),
        buildId: TrimmedNonEmptyString.make("web-build-1"),
        binaryProvenance: {
          environment: "web",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: TrimmedNonEmptyString.make("web-build-1"),
        },
      };

      const card = yield* publisher.publish(input);
      assert.strictEqual(card.state, "ready");
      assert.strictEqual(card.artifactKind, "web_preview");
      assert.strictEqual(card.testedHead, "abc1234567890");
      assert.isNotNull(card.previewUrl);
      assert.strictEqual(card.expiresAtMs, 1_030_000);
      assert.strictEqual(harness.web.deployCount(), 1);

      // Before expiry, card stays ready.
      yield* TestClock.adjust(Duration.millis(20_000));
      const stillReady = yield* publisher.listByRequest(requestId);
      assert.strictEqual(stillReady[0]?.state, "ready");

      // Past expiresAtMs, card transitions visibly to link_expired!
      yield* TestClock.adjust(Duration.millis(15_000));
      const expired = yield* publisher.listByRequest(requestId);
      assert.strictEqual(expired[0]?.state, "link_expired");
      assert.include(expired[0]?.edgeDetail ?? "", "expired");
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "refuses preview.eas_update BEFORE claim with needs_fresh_binary when native inputs change",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      const sql = yield* SqlClient.SqlClient;

      const baseNative: NativeFingerprintInputs = {
        iosFiles: { "ios/App/AppDelegate.mm": "hash-v1" },
        appConfigNative: { "app.json:plugins": "plugins-v1" },
        nativeDependencies: { expo: "~52.0.0", "react-native": "0.76.0" },
        podfileLockSha256: "podlock-v1",
        expoFingerprint: null,
      };
      const changedNative: NativeFingerprintInputs = {
        ...baseNative,
        nativeDependencies: {
          ...baseNative.nativeDependencies,
          "expo-camera": "~16.0.0",
        },
      };
      const baseFp = computeNativeFingerprint(baseNative);
      const changedFp = computeNativeFingerprint(changedNative);

      // Publish initial iOS device build with simulator verification provenance separated from device binary.
      const deviceCard = yield* publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "ios_device_build",
        testedHead: TrimmedNonEmptyString.make("head-base-0001"),
        buildId: TrimmedNonEmptyString.make("build-base-1"),
        binaryProvenance: {
          environment: "simulator",
          runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
          nativeFingerprint: TrimmedNonEmptyString.make(baseFp),
          verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-base"),
        },
      });
      assert.strictEqual(deviceCard.state, "ready");
      assert.strictEqual(deviceCard.binaryProvenance.environment, "device");
      assert.strictEqual(deviceCard.binaryProvenance.verifiedOnBinaryId, "sim-binary-base");
      assert.isDefined(deviceCard.binaryProvenance.installableBinaryId);
      assert.notStrictEqual(
        deviceCard.binaryProvenance.installableBinaryId,
        deviceCard.binaryProvenance.verifiedOnBinaryId,
      );

      const claimsBefore = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM factory_steering_effects
      `;
      assert.strictEqual(claimsBefore[0]?.count, 1);

      // Now attempt OTA update after native dependency changed -> MUST refuse BEFORE claim!
      const otaCard = yield* publisher.publish(
        {
          requestId,
          runId,
          stepId,
          attemptId,
          fence: baseFence,
          targetKind: "eas_compatible_update",
          testedHead: TrimmedNonEmptyString.make("head-native-0002"),
          buildId: TrimmedNonEmptyString.make("build-ota-2"),
          binaryProvenance: {
            environment: "device",
            runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
            nativeFingerprint: TrimmedNonEmptyString.make(changedFp),
            verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-head2"),
          },
        },
        {
          baseNativeInputs: baseNative,
          currentNativeInputs: changedNative,
        },
      );

      assert.strictEqual(otaCard.state, "needs_fresh_binary");
      assert.include(otaCard.edgeDetail ?? "", "package.json:nativeDep:expo-camera");
      assert.isNull(otaCard.previewUrl);

      // Zero new claims in factory_steering_effects and zero EAS update submissions!
      const claimsAfter = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM factory_steering_effects
      `;
      assert.strictEqual(claimsAfter[0]?.count, 1);
      assert.strictEqual(harness.eas.submissionCount(), 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "transitions to submission_ambiguous on EAS timeout and settles via reconcile(cardId) with zero duplicate submissions",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      yield* TestClock.adjust(Duration.millis(5_000_000));

      harness.eas.setFailureMode("timeout_after_accept");

      const card = yield* publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "ios_device_build",
        testedHead: TrimmedNonEmptyString.make("head-ambig-0001"),
        buildId: TrimmedNonEmptyString.make("build-ambig-1"),
        binaryProvenance: {
          environment: "simulator",
          runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
          nativeFingerprint: TrimmedNonEmptyString.make("fp-ambig-1"),
          verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-ambig"),
        },
      });

      const expectedReadbackKey = computeEasReadbackKey(card.effectKey);
      assert.strictEqual(card.state, "submission_ambiguous");
      assert.strictEqual(card.remoteRef, expectedReadbackKey);
      assert.include(card.edgeDetail ?? "", expectedReadbackKey);
      assert.strictEqual(harness.eas.submissionCount(expectedReadbackKey), 1);

      // Reconcile queries EAS readback using recorded readbackKey -> transitions to ready with ZERO re-submissions.
      const reconciled = yield* publisher.reconcile(card.cardId);
      assert.isTrue(reconciled.reconciled);
      assert.strictEqual(reconciled.card.state, "ready");
      assert.isNotNull(reconciled.card.previewUrl);
      assert.strictEqual(reconciled.card.binaryProvenance.verifiedOnBinaryId, "sim-binary-ambig");
      assert.isDefined(reconciled.card.binaryProvenance.installableBinaryId);
      assert.notStrictEqual(
        reconciled.card.binaryProvenance.installableBinaryId,
        "sim-binary-ambig",
      );
      assert.strictEqual(harness.eas.submissionCount(expectedReadbackKey), 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "blocks preview publish when an active steering hold exists or run is not accepted",
  () => {
    const harness = makeHarness({ enforceAcceptance: true });
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      const sql = yield* SqlClient.SqlClient;

      const input: PreviewPublishInput = {
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "web_preview",
        testedHead: TrimmedNonEmptyString.make("head-gate-0001"),
        buildId: TrimmedNonEmptyString.make("build-gate-1"),
        binaryProvenance: {
          environment: "web",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: TrimmedNonEmptyString.make("build-gate-1"),
        },
      };

      // Without accepted verdicts, publish fails with not_accepted.
      const unaccepted = yield* Effect.flip(publisher.publish(input));
      assert.strictEqual(unaccepted.reason, "not_accepted");

      // Seed frozen criterion + valid verification artifact + pass verdict -> run accepted.
      const criterionId = CriterionId.make("crit:web-1");
      yield* harness.verdicts.freezeCriteria({
        requestId,
        intentRevision: FactoryIntentRevision.make(0),
        criteria: [
          {
            criterionId,
            requestId,
            intentRevision: FactoryIntentRevision.make(0),
            platform: "web",
            title: TrimmedNonEmptyString.make("Renders heading"),
            expectationText: TrimmedNonEmptyString.make("Shows app heading"),
            textSha256: sha256("Shows app heading"),
            scopeStepIds: [stepId],
            createdAtMs: 1_000,
          },
        ],
      });
      const bytes = new TextEncoder().encode("screenshot-bytes");
      const artifact = yield* harness.artifacts.service.record({
        artifactId: ArtifactId.make("art:web-1"),
        requestId,
        runId,
        stepId,
        kind: "screenshot",
        mimeType: "image/png",
        bytes,
        binding: {
          buildId: TrimmedNonEmptyString.make("build-gate-1"),
          headRevision: TrimmedNonEmptyString.make("head-gate-0001"),
          attemptId,
          criterionId,
          toolCallId: TrimmedNonEmptyString.make("tool-1"),
          contentSha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          intentRevision: FactoryIntentRevision.make(0),
          viewers: [pm],
        },
      });
      yield* harness.verdicts.submit({
        criterionId,
        requestId,
        runId,
        attemptId,
        intentRevision: FactoryIntentRevision.make(0),
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "Shows app heading",
        observedSummary: "Heading visible",
        artifactIds: [artifact.artifactId],
      });

      // Now insert an active hold -> OutboundDispatcher MUST refuse with hold_active!
      yield* sql`
      INSERT INTO factory_steering_commands (
        command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
        expected_intent_revision, received_at, delivery_state
      ) VALUES (
        'cmd:hold-1', '{}', ${requestId}, ${pm}, 'steer', ${stepId}, ${attemptId},
        0, '2026-12-08T00:00:00.000Z', 'received'
      )
    `;
      yield* sql`
      INSERT INTO factory_steering_holds (
        hold_id, command_id, request_id, step_id, state, classification, created_at
      ) VALUES (
        'hold:1', 'cmd:hold-1', ${requestId}, ${stepId}, 'held', 'pending', '2026-12-08T00:00:00.000Z'
      )
    `;

      const heldError = yield* Effect.flip(publisher.publish(input));
      assert.strictEqual(heldError.reason, "hold_active");
      assert.strictEqual(harness.web.deployCount(), 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "S1-06 / S1-12 / S1-18: rejects head/build mismatch, computes link_expired read-only, rebuilds missing card from dispatcher, and keeps submission_ambiguous on Unknown readback",
  () => {
    const harness = makeHarness({ webTtlMs: 10_000, enforceAcceptance: true });
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.adjust(Duration.millis(2_000_000));

      const criterionId = CriterionId.make("crit:web-s1");
      yield* harness.verdicts.freezeCriteria({
        requestId,
        intentRevision: FactoryIntentRevision.make(0),
        criteria: [
          {
            criterionId,
            requestId,
            intentRevision: FactoryIntentRevision.make(0),
            platform: "web",
            title: TrimmedNonEmptyString.make("Verified head A"),
            expectationText: TrimmedNonEmptyString.make("Displays 'Head A'"),
            textSha256: sha256("Displays 'Head A'"),
            scopeStepIds: [stepId],
            createdAtMs: 1_000,
          },
        ],
      });
      const bytes = new TextEncoder().encode("head-a-proof");
      const artifact = yield* harness.artifacts.service.record({
        artifactId: ArtifactId.make("art:web-s1"),
        requestId,
        runId,
        stepId,
        kind: "screenshot",
        mimeType: "image/png",
        bytes,
        binding: {
          buildId: TrimmedNonEmptyString.make("build-A"),
          headRevision: TrimmedNonEmptyString.make("head-A"),
          attemptId,
          criterionId,
          toolCallId: TrimmedNonEmptyString.make("tool-s1"),
          contentSha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          intentRevision: FactoryIntentRevision.make(0),
          viewers: [pm],
        },
      });
      yield* harness.verdicts.submit({
        criterionId,
        requestId,
        runId,
        attemptId,
        intentRevision: FactoryIntentRevision.make(0),
        headRevision: "head-A",
        buildId: "build-A",
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "Displays 'Head A'",
        observedSummary: "Observed Head A",
        artifactIds: [artifact.artifactId],
      });

      // S1-06: Pass on head-A cannot publish head-B -> not_accepted!
      const wrongHead = yield* Effect.flip(
        publisher.publish({
          requestId,
          runId,
          stepId,
          attemptId,
          fence: baseFence,
          targetKind: "web_preview",
          testedHead: TrimmedNonEmptyString.make("head-B"),
          buildId: TrimmedNonEmptyString.make("build-A"),
          binaryProvenance: {
            environment: "web",
            runtimeVersion: null,
            nativeFingerprint: null,
            verifiedOnBinaryId: TrimmedNonEmptyString.make("build-A"),
          },
        }),
      );
      assert.strictEqual(wrongHead.reason, "not_accepted");

      // Publish matching head-A / build-A succeeds.
      const cardA = yield* publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "web_preview",
        testedHead: TrimmedNonEmptyString.make("head-A"),
        buildId: TrimmedNonEmptyString.make("build-A"),
        binaryProvenance: {
          environment: "web",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: TrimmedNonEmptyString.make("build-A"),
        },
      });
      assert.strictEqual(cardA.state, "ready");

      // S1-12: Simulate missing card after confirmed effect -> retry rebuilds from dispatcher.getEffect!
      yield* sql`DELETE FROM factory_preview_cards WHERE card_id = ${cardA.cardId}`;
      const rebuilt = yield* publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "web_preview",
        testedHead: TrimmedNonEmptyString.make("head-A"),
        buildId: TrimmedNonEmptyString.make("build-A"),
        binaryProvenance: {
          environment: "web",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: TrimmedNonEmptyString.make("build-A"),
        },
      });
      assert.strictEqual(rebuilt.state, "ready");
      assert.strictEqual(rebuilt.previewUrl, cardA.previewUrl);

      // S1-18: listByRequest computes link_expired without mutating DB (safe under PRAGMA query_only = ON!).
      yield* TestClock.adjust(Duration.millis(20_000));
      yield* sql`PRAGMA query_only = ON`;
      const readOnlyList = yield* publisher.listByRequest(requestId);
      assert.strictEqual(readOnlyList[0]?.state, "link_expired");
      yield* sql`PRAGMA query_only = OFF`;

      // S1-18: Reconcile when readback returns Unknown keeps submission_ambiguous (never ready with null previewUrl).
      const registry = yield* OutboundSenderRegistryPort;
      let readbackCount = 0;
      yield* registry.register({
        effectType: "build.eas_submit",
        capabilities: { readback: true, idempotent: false },
        send: () =>
          Effect.fail(
            new OutboundEffectSender.OutboundSendError({
              operation: "send",
              cause: new Error("timeout"),
            }),
          ),
        readback: () =>
          Effect.sync(() => {
            readbackCount += 1;
            // First readback settles dispatcher as sent; second readback (metadata fetch) returns Unknown.
            return readbackCount === 1
              ? { _tag: "Sent" as const, remoteRef: "opaque-remote-ref" }
              : { _tag: "Unknown" as const };
          }),
      });
      const ambigCard = yield* publisher.publish(
        {
          requestId,
          runId,
          stepId,
          attemptId,
          fence: baseFence,
          targetKind: "ios_device_build",
          testedHead: TrimmedNonEmptyString.make("head-A"),
          buildId: TrimmedNonEmptyString.make("build-A"),
          binaryProvenance: {
            environment: "simulator",
            runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
            nativeFingerprint: TrimmedNonEmptyString.make("fp-unk"),
            verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-bin-unk"),
          },
        },
        { enforceAcceptance: false },
      );
      assert.strictEqual(ambigCard.state, "submission_ambiguous");
      const recUnk = yield* publisher.reconcile(ambigCard.cardId);
      assert.isFalse(recUnk.reconciled);
      assert.strictEqual(recUnk.card.state, "submission_ambiguous");
      assert.isNull(recUnk.card.previewUrl);
    }).pipe(Effect.provide(harness.layer));
  },
);

// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 fixture digests for acceptance tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId, CommandId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import type { PreviewPublishInput } from "@t3tools/contracts/factoryPreview";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeFakeArtifactStore,
  makeFakeOutboundSenderRegistry,
  makeFakeVerdictPort,
} from "../verification/fakes/FakeVerificationPorts.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import { MINIMAL_PNG_BYTES } from "../plugins/verifiers/web/WebBrowserDriver.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as PreviewRpc from "./PreviewRpc.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import { currentVerifiedPreview } from "./CandidatePreviewTurn.ts";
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
  readonly previewStep?: FactoryStepId;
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
    Effect.all([
      runFactorySteeringMigrations(),
      runFactoryPreviewMigrations(),
      runFactoryExecutionMigrations(),
    ]),
  ).pipe(Layer.provideMerge(sqlite));

  const registryLayer = Layer.succeed(OutboundSenderRegistryPort, registry);
  const senderLayer = Layer.succeed(OutboundEffectSender.OutboundEffectSender, registry.sender);
  const coordinatorLayer = FakeSteeringCoordinator.layer({
    step: { _tag: "Active", currentAttemptId: attemptId },
    pm,
    attempt: {
      requestId,
      stepId: options?.previewStep ?? stepId,
      intentRevision: FactoryIntentRevision.make(0),
    },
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

  const ledgerLayer = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
    Layer.provideMerge(sqlite),
  );
  const registerSenders = Layer.effectDiscard(
    Effect.all([registerWebPreviewSender(web.transport), registerEasPreviewSenders(eas.transport)]),
  ).pipe(Layer.provideMerge(registryLayer), Layer.provideMerge(ledgerLayer));

  const serviceLayer = (
    options?.enforceAcceptance === true
      ? previewPublisherLayer
      : previewPublisherLayerWith({ enforceAcceptance: false })
  ).pipe(
    Layer.provideMerge(previewStoreLayer),
    Layer.provideMerge(dispatcherLayer),
    Layer.provideMerge(registerSenders),
    Layer.provideMerge(verdictLayer),
    Layer.provideMerge(Layer.succeed(ArtifactStorePort, artifacts.service)),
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

it.effect("withholds the URL when a web deployment disappears before publication returns", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const publisher = yield* PreviewPublisherService;
    yield* registerWebPreviewSender({
      ...harness.web.transport,
      lookupByReadbackKey: () => Effect.succeed({ _tag: "NotFound" }),
    });
    const buildId = TrimmedNonEmptyString.make("web-build-1");
    const card = yield* publisher.publish({
      requestId,
      runId,
      stepId,
      attemptId,
      fence: baseFence,
      targetKind: "web_preview",
      testedHead: TrimmedNonEmptyString.make("abc1234567890"),
      buildId,
      binaryProvenance: {
        environment: "web",
        runtimeVersion: null,
        nativeFingerprint: null,
        verifiedOnBinaryId: buildId,
      },
    });
    assert.strictEqual(card.state, "blocked");
    assert.isNull(card.previewUrl);
    assert.strictEqual(harness.web.deployCount(), 1);
  }).pipe(Effect.provide(harness.layer));
});

const previewStep = FactoryStepId.make("preview:cand:first");
const seedVerifiedPreview = Effect.gen(function* () {
  yield* runFactoryExecutionMigrations();
  const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
  const publisher = yield* PreviewPublisherService;
  const sql = yield* SqlClient.SqlClient;
  const projectId = "project:preview";
  const { correlationId, status } = yield* ledger.createCorrelation({
    projectId,
    requestId,
    pmThreadId: requestId,
    interpretedRunId: runId,
    workflowId: "factory.intake.triage",
    intentRevision: 0,
  });
  const buildId = TrimmedNonEmptyString.make("build:one");
  const headSha = TrimmedNonEmptyString.make("b".repeat(40));
  const manifest = {
    projectId,
    requestId,
    correlationId,
    runId,
    stepId: "step:build",
    attemptId,
    workerId: "local",
    leaseId: "lease",
    leaseFence: 1,
    baseSha: "a".repeat(40),
    headSha,
    branchName: "candidate",
    workspacePath: "/repo",
    buildId,
    buildDigest: "c".repeat(64),
    changedPaths: ["index.html"],
    status: "committed",
  };
  yield* ledger.recordCandidateManifest({
    baselineFindings: [],
    ...manifest,
    candidateId: "cand:first",
    nowMs: 1,
  });
  yield* sql`UPDATE factory_candidate_jobs SET status='verified', intent_revision=0`;
  const input: PreviewPublishInput = {
    requestId,
    runId,
    stepId: previewStep,
    attemptId,
    fence: baseFence,
    targetKind: "web_preview",
    testedHead: headSha,
    buildId,
    binaryProvenance: {
      environment: "web",
      runtimeVersion: null,
      nativeFingerprint: null,
      verifiedOnBinaryId: buildId,
    },
  };
  const publish = publisher.publish(input);
  return { ledger, publisher, input, publish, manifest, correlationId, status };
});

const recordWebProof = Effect.fn("Test.recordWebProof")(function* (
  harness: ReturnType<typeof makeHarness>,
  headSha: string,
  buildId: string,
  bytes = MINIMAL_PNG_BYTES,
  platform: "web" | "ios" | "android" = "web",
) {
  const criterionId = CriterionId.make("crit:web-s1");
  yield* harness.verdicts.freezeCriteria({
    requestId,
    intentRevision: FactoryIntentRevision.make(0),
    criteria: [
      {
        criterionId,
        requestId,
        intentRevision: FactoryIntentRevision.make(0),
        platform,
        title: TrimmedNonEmptyString.make("Verified head A"),
        expectationText: TrimmedNonEmptyString.make("Displays 'Head A'"),
        textSha256: sha256("Displays 'Head A'"),
        scopeStepIds: [stepId],
        createdAtMs: 1_000,
      },
    ],
  });
  const artifact = yield* harness.artifacts.service.record({
    artifactId: ArtifactId.make("art:web-s1"),
    requestId,
    runId,
    stepId,
    kind: "screenshot",
    mimeType: "image/png",
    bytes,
    binding: {
      buildId,
      headRevision: headSha,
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
    headRevision: headSha,
    buildId,
    pluginName: `factory.verifier.${platform}`,
    pluginVersion: "1.0.0",
    verdict: "pass",
    executed: true,
    expectedSummary: "Displays 'Head A'",
    observedSummary: "Observed Head A",
    artifactIds: [artifact.artifactId],
  });
});

const invalidateProofDuringLookup = Effect.fn("Test.invalidateProofDuringLookup")(function* (
  harness: ReturnType<typeof makeHarness>,
) {
  const transport = harness.web.transport;
  yield* registerWebPreviewSender({
    ...transport,
    lookupByReadbackKey: (query) =>
      transport.lookupByReadbackKey!(query).pipe(
        Effect.tap(() =>
          harness.artifacts.service
            .invalidateForSteps({
              requestId,
              stepIds: [stepId],
              commandId: CommandId.make("invalidate-proof"),
            })
            .pipe(Effect.orDie),
        ),
      ),
  });
});

it.effect.each(["initial", "duplicate", "recovered"] as const)(
  "withholds the %s publication if proof disappears during deployment lookup",
  (phase) => {
    const harness = makeHarness({ previewStep, enforceAcceptance: true });
    return Effect.gen(function* () {
      const { publisher, input, manifest } = yield* seedVerifiedPreview;
      yield* recordWebProof(harness, manifest.headSha, manifest.buildId);
      const publish = publisher.publish(input, {
        candidateProof: {
          viewerActorId: pm,
          producerAttemptId: manifest.attemptId,
          intentRevision: FactoryIntentRevision.make(0),
        },
      });
      if (phase !== "initial") {
        const first = yield* publish;
        assert.strictEqual(first.state, "ready");
        if (phase === "recovered") {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM factory_preview_cards WHERE card_id = ${first.cardId}`;
        }
      }
      yield* invalidateProofDuringLookup(harness);
      const returned = yield* publish;
      assert.strictEqual(returned.state, "blocked");
      assert.isNull(returned.previewUrl);
      assert.strictEqual(harness.web.deployCount(), 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("rejects a stored pass backed by a truncated screenshot before dispatch", () => {
  const harness = makeHarness({ previewStep, enforceAcceptance: true });
  return Effect.gen(function* () {
    const { publisher, input, manifest } = yield* seedVerifiedPreview;
    yield* recordWebProof(
      harness,
      manifest.headSha,
      manifest.buildId,
      MINIMAL_PNG_BYTES.slice(0, -12),
    );
    const result = yield* Effect.result(
      publisher.publish(input, {
        candidateProof: {
          viewerActorId: pm,
          producerAttemptId: manifest.attemptId,
          intentRevision: FactoryIntentRevision.make(0),
        },
      }),
    );
    assert.strictEqual(result._tag === "Failure" && result.failure.reason, "not_accepted");
    assert.strictEqual(harness.web.deployCount(), 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["ios", "web"] as const)(
  "requires readable device proof before the first authenticated submission (%s)",
  (platform) => {
    const harness = makeHarness({ enforceAcceptance: true });
    const roles = makeFakeProjectRoleStore();
    const projectId = ProjectId.make("project:mobile");
    const layer = PreviewRpc.layer.pipe(
      Layer.provideMerge(harness.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service)),
    );
    return Effect.gen(function* () {
      const rpc = yield* PreviewRpc.PreviewRpc;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE factory_requests(request_id TEXT PRIMARY KEY, intent_revision INTEGER)`;
      yield* sql`INSERT INTO factory_requests VALUES (${requestId}, 0)`;
      yield* roles.service.bindRequestProject(requestId, projectId);
      const { ledger, correlationId, status, input } = yield* seedVerifiedPreview;
      const { testedHead, buildId } = input;
      yield* recordWebProof(harness, testedHead, buildId, MINIMAL_PNG_BYTES, platform);
      const publish = Effect.fn("test.publishDevice")(function* (actorId: typeof pm) {
        const subject = "user:" + actorId;
        roles.registerPrincipal({ subject, actorId, displayName: actorId });
        yield* roles.service.setRole({ projectId, actorId, role: "pm" });
        return yield* rpc.publish(
          {
            requestId,
            runId,
            stepId,
            attemptId,
            fence: baseFence,
            targetKind: "ios_device_build",
            testedHead,
            buildId,
            binaryProvenance: {
              environment: "simulator",
              runtimeVersion: null,
              nativeFingerprint: null,
              verifiedOnBinaryId: buildId,
            },
          },
          { subject, scopes: [AuthOrchestrationOperateScope] },
        );
      });
      const denied = yield* Effect.result(publish(SteeringAuthorId.make("other")));
      assert.deepStrictEqual([denied._tag, harness.eas.submissionCount()], ["Failure", 0]);
      if (platform === "web") {
        const wrongPlatform = yield* Effect.result(publish(pm));
        assert.deepStrictEqual([wrongPlatform._tag, harness.eas.submissionCount()], ["Failure", 0]);
        return;
      }
      yield* ledger.updateCorrelation(correlationId, { status: "cancelled" });
      const stopped = yield* Effect.result(publish(pm));
      assert.deepStrictEqual([stopped._tag, harness.eas.submissionCount()], ["Failure", 0]);
      yield* ledger.updateCorrelation(correlationId, { status });
      const accepted = yield* publish(pm);
      assert.strictEqual(accepted.card.state, "ready");
      assert.strictEqual(harness.eas.submissionCount(), 1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["ready", "submission_ambiguous"] as const)(
  "requires readable device proof to show or retry a %s install",
  (state) => {
    const harness = makeHarness({ enforceAcceptance: true });
    return Effect.gen(function* () {
      const { publisher, ledger, correlationId, status, input } = yield* seedVerifiedPreview;
      const { testedHead, buildId } = input;
      yield* recordWebProof(harness, testedHead, buildId, MINIMAL_PNG_BYTES, "ios");
      if (state === "submission_ambiguous") harness.eas.setFailureMode("timeout_before_accept");
      const card = yield* publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "ios_device_build",
        testedHead,
        buildId,
        binaryProvenance: {
          environment: "simulator",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: buildId,
        },
      });
      assert.strictEqual(card.state, state);
      harness.eas.setFailureMode("none");
      const beforeRetry = harness.eas.submissionCount();
      const other = SteeringAuthorId.make("reviewer");
      const [listed] = yield* publisher.listByRequest(requestId, other);
      const denied = yield* publisher.reconcile(card.cardId, () => Effect.succeed(other));
      assert.deepStrictEqual(
        [listed?.state, denied.card.state, denied.card.previewUrl, harness.eas.submissionCount()],
        ["blocked", "blocked", null, beforeRetry],
      );
      yield* ledger.updateCorrelation(correlationId, { status: "cancelled" });
      const [stopped] = yield* publisher.listByRequest(requestId, pm);
      const retry = yield* publisher.reconcile(card.cardId, () => Effect.succeed(pm));
      assert.deepStrictEqual(
        [stopped?.state, stopped?.previewUrl, retry.card.state, harness.eas.submissionCount()],
        ["blocked", null, "blocked", beforeRetry],
      );
      yield* ledger.updateCorrelation(correlationId, { status });
      const authorized = yield* publisher.reconcile(card.cardId, () => Effect.succeed(pm));
      assert.strictEqual(authorized.card.state, "ready");
      assert.strictEqual(
        harness.eas.submissionCount(),
        beforeRetry + Number(state === "submission_ambiguous"),
      );
      assert.strictEqual(harness.eas.recordsByReadbackKey().size, 1);
      yield* harness.artifacts.service.invalidateForSteps({
        requestId,
        stepIds: [stepId],
        commandId: CommandId.make("withdraw-proof"),
      });
      const [lost] = yield* publisher.listByRequest(requestId, pm);
      assert.strictEqual(lost?.blockedReason, "proof_unavailable");
      assert.isNull(lost?.previewUrl);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["candidate", "worker"] as const)(
  "withdraws %s links when the viewer cannot read the original proof",
  (source) => {
    const publishedStep = source === "candidate" ? previewStep : FactoryStepId.make("step:build");
    const harness = makeHarness({ previewStep: publishedStep, enforceAcceptance: true });
    return Effect.gen(function* () {
      const { publisher, input, manifest } = yield* seedVerifiedPreview;
      yield* recordWebProof(harness, manifest.headSha, manifest.buildId);
      const first = yield* publisher.publish(
        { ...input, stepId: publishedStep },
        {
          candidateProof: {
            producerAttemptId: manifest.attemptId,
            viewerActorId: pm,
            intentRevision: FactoryIntentRevision.make(0),
          },
        },
      );
      assert.strictEqual(first.state, "ready");
      const other = SteeringAuthorId.make("reviewer");
      const retry = yield* publisher.reconcile(first.cardId, () => Effect.succeed(other));
      assert.strictEqual(retry.card.state, "blocked");
      assert.isNull(retry.card.previewUrl);
      const [hidden] = yield* publisher.listByRequest(requestId, other);
      assert.strictEqual(hidden?.state, "blocked");
      assert.strictEqual(hidden?.blockedReason, "proof_unavailable");
      assert.isNull(hidden?.previewUrl);
      const [visible] = yield* publisher.listByRequest(requestId, pm);
      assert.strictEqual(visible?.previewUrl, first.previewUrl);
      yield* invalidateProofDuringLookup(harness);
      const [lost] = yield* publisher.listByRequest(requestId, pm);
      assert.strictEqual(lost?.state, "blocked");
      assert.strictEqual(lost?.blockedReason, "proof_unavailable");
      assert.isNull(lost?.previewUrl);
      assert.strictEqual(harness.web.deployCount(), 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("opens a build a person still has to look at as a website, never as an app", () => {
  const harness = makeHarness({ previewStep });
  return Effect.gen(function* () {
    const { ledger, publish } = yield* seedVerifiedPreview;
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryEvidenceMigrations();
    yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
    // Without a frozen sentence for a person this is an ordinary project check, which never opens.
    assert.isUndefined(yield* currentVerifiedPreview(ledger, requestId, runId, "web"));
    yield* sql`INSERT INTO factory_evidence_criteria(criterion_id,request_id,intent_revision,platform,title,
      expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
      VALUES ('crit:look',${requestId},0,'web','Green',${lookSentence + "The button is green"},${"a".repeat(64)},'["build"]',1)`;
    assert.isDefined(yield* currentVerifiedPreview(ledger, requestId, runId, "web"));
    assert.isUndefined(yield* currentVerifiedPreview(ledger, requestId, runId));
    assert.strictEqual((yield* publish).state, "ready");
    yield* sql`UPDATE factory_candidate_jobs SET status='failed'`;
    assert.isUndefined(yield* currentVerifiedPreview(ledger, requestId, runId, "web"));
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "withdraws the preview if cancellation arrives while reading the verification job",
  () => {
    const harness = makeHarness({ previewStep });
    return Effect.gen(function* () {
      const { ledger, correlationId } = yield* seedVerifiedPreview;
      const current = yield* currentVerifiedPreview(
        {
          ...ledger,
          getCandidateVerification: (candidateId) =>
            ledger
              .getCandidateVerification(candidateId)
              .pipe(
                Effect.tap(() => ledger.updateCorrelation(correlationId, { status: "cancelled" })),
              ),
        },
        requestId,
      );
      assert.isUndefined(current);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  "cancelled",
  "missing proof",
  "worker missing proof",
  "worker cancelled",
  "worker unchanged",
  "unchanged",
] as const)("checks the candidate after interrupted send lookup with %s", (cause) => {
  const worker = cause.startsWith("worker ");
  const buildStep = FactoryStepId.make("step:build");
  const harness = makeHarness({
    previewStep: worker ? buildStep : previewStep,
    enforceAcceptance: true,
  });
  return Effect.gen(function* () {
    const { ledger, publisher, publish, input, correlationId, manifest } =
      yield* seedVerifiedPreview;
    yield* recordWebProof(harness, manifest.headSha, manifest.buildId);
    const transport = harness.web.transport;
    yield* registerWebPreviewSender({
      ...transport,
      deploy: () =>
        Effect.fail(
          new OutboundEffectSender.OutboundSendError({
            operation: "preview.web.deploy",
            cause: new Error("interrupted"),
          }),
        ),
    });
    const pending = yield* worker ? publisher.publish({ ...input, stepId: buildStep }) : publish;
    assert.strictEqual(pending.state, "submission_ambiguous");
    yield* registerWebPreviewSender(transport);
    const denied = yield* publisher.reconcile(pending.cardId, () =>
      Effect.succeed(SteeringAuthorId.make("reviewer")),
    );
    assert.strictEqual(harness.web.deployCount(), 0);
    assert.strictEqual(denied.card.state, "blocked");
    if (cause.endsWith("missing proof")) {
      yield* invalidateProofDuringLookup(harness);
    } else if (cause.endsWith("cancelled")) {
      yield* registerWebPreviewSender({
        ...transport,
        lookupByReadbackKey: (query) =>
          ledger
            .updateCorrelation(correlationId, { status: "cancelled" })
            .pipe(Effect.orDie, Effect.andThen(transport.lookupByReadbackKey!(query))),
      });
    }
    const recovery = yield* publisher.reconcile(pending.cardId, () => Effect.succeed(pm));
    if (cause.endsWith("unchanged")) {
      assert.strictEqual(harness.web.deployCount(), 1);
      assert.strictEqual(recovery.card.state, "ready");
      assert.isNotNull(recovery.card.previewUrl);
      return;
    }
    assert.strictEqual(harness.web.deployCount(), 0);
    assert.strictEqual(recovery.card.state, "blocked");
    assert.isNull(recovery.card.previewUrl);
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), []);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["candidate", "worker"] as const)(
  "withdraws a %s preview when the run stops or a newer build replaces it at the same revision",
  (source) => {
    const publishedStep = source === "candidate" ? previewStep : FactoryStepId.make("step:build");
    const harness = makeHarness({ previewStep: publishedStep });
    return Effect.gen(function* () {
      const { ledger, publisher, input, manifest, correlationId, status } =
        yield* seedVerifiedPreview;
      const publish = publisher.publish({ ...input, stepId: publishedStep });
      const first = yield* publish;
      assert.strictEqual(first.state, "ready");
      let readbacks = 0;
      const transport = harness.web.transport;
      yield* registerWebPreviewSender({
        ...transport,
        lookupByReadbackKey: (query) => {
          readbacks++;
          return transport.lookupByReadbackKey!(query);
        },
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_execution_correlations SET request_id='other' WHERE correlation_id=${correlationId}`;
      const unbound = Option.getOrThrow(yield* publisher.getCard(first.cardId));
      assert.strictEqual(unbound.state, "blocked");
      assert.isNull(unbound.previewUrl);
      assert.strictEqual((yield* Effect.result(publish))._tag, "Failure");
      assert.strictEqual(harness.web.deployCount(), 1);
      yield* sql`UPDATE factory_execution_correlations SET request_id=${requestId} WHERE correlation_id=${correlationId}`;
      for (const stopped of ["cancelled", "failed", "budget_exceeded", "timed_out", "superseded"]) {
        yield* ledger.updateCorrelation(correlationId, { status: stopped });
        const withdrawn = Option.getOrThrow(yield* publisher.getCard(first.cardId));
        assert.strictEqual(withdrawn.state, "blocked", stopped);
        assert.isNull(withdrawn.previewUrl);
        assert.strictEqual((yield* Effect.flip(publish)).reason, "not_accepted");
      }
      assert.strictEqual(readbacks, 0);
      yield* ledger.updateCorrelation(correlationId, { status });
      assert.strictEqual(Option.getOrThrow(yield* publisher.getCard(first.cardId)).state, "ready");
      assert.strictEqual(readbacks, 1);
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        ...manifest,
        candidateId: "cand:replacement",
        buildId: "build:two",
        nowMs: 2,
      });
      const [stale] = yield* publisher.listByRequest(requestId);
      assert.strictEqual(stale?.state, "blocked");
      assert.isNull(stale?.previewUrl);
      assert.isNull(Option.getOrThrow(yield* publisher.getCard(first.cardId)).previewUrl);
      assert.strictEqual(readbacks, 1);
      yield* TestClock.adjust(Duration.millis(60_000));
      const renewal = yield* Effect.flip(publish);
      assert.strictEqual(harness.web.deployCount(), 1);
      assert.strictEqual(renewal.reason, "not_accepted");
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["none", "timeout_after_accept"] as const)(
  "does not resubmit an existing device effect without a pinned candidate (%s)",
  (mode) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      const buildId = TrimmedNonEmptyString.make("build:one");
      const device: PreviewPublishInput = {
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "ios_device_build",
        testedHead: TrimmedNonEmptyString.make("b".repeat(40)),
        buildId,
        binaryProvenance: {
          environment: "simulator",
          verifiedOnBinaryId: buildId,
          runtimeVersion: null,
          nativeFingerprint: null,
        },
      };
      harness.eas.setFailureMode(mode);
      const original = yield* publisher.publish(device);
      assert.strictEqual(original.state, mode === "none" ? "ready" : "submission_ambiguous");
      yield* seedVerifiedPreview;
      harness.eas.setFailureMode("none");
      const retried = yield* Effect.result(publisher.publish(device));
      assert.strictEqual(harness.eas.submissionCount(), 1);
      assert.isFalse(retried._tag === "Success" && retried.success.state === "ready");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_execution_correlations SET request_id='other' WHERE request_id=${requestId}`;
      const [orphaned] = yield* publisher.listByRequest(requestId, pm);
      assert.strictEqual(orphaned?.state, "blocked");
      assert.isNull(orphaned?.previewUrl);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["cancelled before send", "reassigned", "same attempt", "new attempt"] as const)(
  "binds a device submission to the candidate that was reviewed (%s)",
  (replacement) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { ledger, publisher, input, manifest, correlationId } = yield* seedVerifiedPreview;
      const device: PreviewPublishInput = {
        ...input,
        stepId,
        targetKind: "ios_device_build",
        binaryProvenance: {
          ...input.binaryProvenance,
          environment: "simulator",
        },
      };
      if (replacement === "same attempt") {
        const simulator = yield* publisher.publish({
          ...device,
          targetKind: "ios_simulator_build",
        });
        const metadata = Option.getOrThrow(yield* publisher.getCard(simulator.cardId));
        assert.strictEqual(metadata.state, "ready");
        assert.isNull(metadata.previewUrl);
        assert.strictEqual(harness.eas.submissionCount(), 0);
      }
      if (replacement === "cancelled before send") {
        yield* Effect.result(
          publisher.publish(device, {
            authorize: ledger
              .updateCorrelation(correlationId, { status: "cancelled" })
              .pipe(Effect.orDie, Effect.asVoid),
          }),
        );
        assert.strictEqual(harness.eas.submissionCount(), 0);
        return;
      }
      const card = yield* publisher.publish(device);
      assert.strictEqual(card.state, "ready");
      if (replacement === "reassigned") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_execution_correlations SET request_id='other' WHERE correlation_id=${correlationId}`;
        const retried = yield* Effect.result(publisher.publish(device));
        assert.strictEqual(harness.eas.submissionCount(), 1);
        assert.strictEqual(retried._tag, "Failure");
        return;
      }
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        ...manifest,
        candidateId: "cand:identical",
        attemptId: replacement === "same attempt" ? attemptId : "attempt:replacement",
        nowMs: 2,
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_candidate_jobs SET status='verified', intent_revision=0`;
      const stale = Option.getOrThrow(yield* publisher.getCard(card.cardId));
      assert.strictEqual(stale.state, "blocked");
      assert.isNull(stale.previewUrl);
      if (replacement === "new attempt") {
        assert.strictEqual((yield* Effect.result(publisher.publish(device)))._tag, "Failure");
        assert.strictEqual(harness.eas.submissionCount(), 1);
      } else {
        const fresh = yield* publisher.publish(device);
        assert.strictEqual(fresh.state, "ready");
        assert.notStrictEqual(fresh.cardId, card.cardId);
        assert.strictEqual((yield* publisher.publish(device)).cardId, fresh.cardId);
        assert.strictEqual(harness.eas.submissionCount(), 2);
      }
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["same attempt", "new attempt"] as const)(
  "does not reuse an old worker receipt after an identical rebuild (%s)",
  (replacement) => {
    const buildStep = FactoryStepId.make("step:build");
    const harness = makeHarness({ previewStep: buildStep });
    return Effect.gen(function* () {
      const { ledger, publisher, input, manifest } = yield* seedVerifiedPreview;
      const sql = yield* SqlClient.SqlClient;
      const publish = publisher.publish({ ...input, stepId: buildStep });
      const first = yield* publish;
      assert.strictEqual(first.state, "ready");
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        ...manifest,
        candidateId: "cand:identical",
        attemptId: replacement === "same attempt" ? attemptId : "attempt:replacement",
        nowMs: 2,
      });
      yield* sql`UPDATE factory_candidate_jobs SET status='verified', intent_revision=0`;
      const stale = Option.getOrThrow(yield* publisher.getCard(first.cardId));
      assert.strictEqual(stale.state, "blocked");
      assert.isNull(stale.previewUrl);
      if (replacement === "new attempt") {
        assert.strictEqual((yield* Effect.result(publish))._tag, "Failure");
        assert.strictEqual(harness.web.deployCount(), 1);
      } else {
        yield* TestClock.adjust(Duration.seconds(30));
        const next = yield* publish;
        assert.notStrictEqual(next.cardId, first.cardId);
        assert.strictEqual(next.state, "ready");
        assert.strictEqual((yield* publish).cardId, next.cardId);
        yield* TestClock.adjust(Duration.seconds(30));
        assert.strictEqual((yield* publish).cardId, next.cardId);
        assert.strictEqual(harness.web.deployCount(), 2);
        yield* TestClock.adjust(Duration.seconds(30));
        const renewed = yield* publish;
        assert.notStrictEqual(renewed.cardId, next.cardId);
        assert.strictEqual((yield* publish).cardId, renewed.cardId);
        assert.strictEqual(harness.web.deployCount(), 3);
      }
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("checks the whole preview list at the end of the last receipt lookup", () => {
  const harness = makeHarness({ webTtlMs: 1000 });
  return Effect.gen(function* () {
    const publisher = yield* PreviewPublisherService;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_requests(request_id TEXT PRIMARY KEY, intent_revision INTEGER)`;
    yield* sql`INSERT INTO factory_requests VALUES (${requestId}, 0)`;
    const publish = (id: string) => {
      const buildId = TrimmedNonEmptyString.make(id);
      return publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "web_preview",
        testedHead: TrimmedNonEmptyString.make("abc1234567890"),
        buildId,
        binaryProvenance: {
          environment: "web",
          runtimeVersion: null,
          nativeFingerprint: null,
          verifiedOnBinaryId: buildId,
        },
      });
    };
    const first = yield* publish("first");
    yield* TestClock.adjust(Duration.millis(100));
    const second = yield* publish("second");
    const transport = harness.web.transport;
    let change: "revision" | "receipt" | "expiry" = "revision";
    yield* registerWebPreviewSender({
      ...transport,
      lookupByReadbackKey: (query) =>
        Effect.gen(function* () {
          if (query.effectKey === second.effectKey) {
            if (change === "revision")
              yield* sql`UPDATE factory_requests SET intent_revision=1`.pipe(Effect.orDie);
            else if (change === "receipt")
              yield* sql`UPDATE factory_steering_effects SET remote_ref=NULL
                WHERE effect_key=${first.effectKey}`.pipe(Effect.orDie);
            else yield* TestClock.adjust(Duration.millis(900));
          }
          return yield* transport.lookupByReadbackKey!(query);
        }),
    });
    const stale = yield* publisher.listByRequest(requestId);
    yield* sql`UPDATE factory_requests SET intent_revision=0`;
    const [original] = yield* sql<{ remote_ref: string }>`
      SELECT remote_ref FROM factory_steering_effects WHERE effect_key=${first.effectKey}`;
    change = "receipt";
    const withdrawn = yield* publisher.listByRequest(requestId);
    assert.strictEqual(withdrawn[0]?.state, "blocked");
    assert.isNull(withdrawn[0]?.previewUrl);
    assert.strictEqual(withdrawn[1]?.previewUrl, second.previewUrl);
    yield* sql`UPDATE factory_steering_effects SET remote_ref=${original!.remote_ref}
      WHERE effect_key=${first.effectKey}`;
    change = "expiry";
    const expired = yield* publisher.listByRequest(requestId);
    assert.deepStrictEqual(
      [stale, expired].map((cards) => cards.map((card) => card.state)),
      [
        ["blocked", "blocked"],
        ["link_expired", "ready"],
      ],
    );
    assert.isNull(stale[0]?.previewUrl);
    assert.isNull(expired[0]?.previewUrl);
    assert.strictEqual(expired[1]?.previewUrl, second.previewUrl);
  }).pipe(Effect.provide(harness.layer));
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

      // Simulate a crash after the dispatcher committed its receipt, before the card update.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_steering_effects
        SET payload_json=json_set(payload_json, '$.buildId', 'previous-build')
        WHERE effect_key=${card.effectKey}`;
      const [mismatched] = yield* publisher.listByRequest(requestId);
      yield* sql`UPDATE factory_preview_cards SET state='submission_ambiguous',
        remote_ref=NULL, preview_url=NULL, expires_at_ms=NULL WHERE card_id=${card.cardId}`;
      const wrongBuild = yield* publisher.reconcile(card.cardId);
      assert.deepStrictEqual(
        [
          mismatched?.state,
          mismatched?.previewUrl,
          wrongBuild.reconciled,
          wrongBuild.card.previewUrl,
        ],
        ["blocked", null, false, null],
      );
      yield* sql`UPDATE factory_steering_effects
        SET payload_json=json_set(payload_json, '$.buildId', ${card.buildId})
        WHERE effect_key=${card.effectKey}`;
      const recovered = yield* publisher.reconcile(card.cardId);
      assert.isTrue(recovered.reconciled);
      assert.strictEqual(recovered.card.state, "ready");
      assert.strictEqual(recovered.card.previewUrl, card.previewUrl);
      assert.strictEqual(recovered.card.expiresAtMs, card.expiresAtMs);
      assert.strictEqual(harness.web.deployCount(), 1);

      // Retrying Publish after the same crash must also recover the committed receipt.
      yield* sql`UPDATE factory_preview_cards SET state='submission_ambiguous',
        remote_ref=NULL, preview_url=NULL, expires_at_ms=NULL WHERE card_id=${card.cardId}`;
      const retried = yield* publisher.publish(input);
      assert.strictEqual(retried.state, "ready");
      assert.strictEqual(retried.previewUrl, card.previewUrl);
      assert.strictEqual(retried.expiresAtMs, card.expiresAtMs);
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
      assert.isNull(expired[0]?.previewUrl);
      const renewed = yield* publisher.publish(input);
      assert.strictEqual(renewed.state, "ready");
      assert.notStrictEqual(renewed.cardId, card.cardId);
      assert.strictEqual((yield* publisher.publish(input)).cardId, renewed.cardId);
      assert.strictEqual(harness.web.deployCount(), 2);
      // The old URL still serves this build, but its receipt cannot confirm the renewal.
      const [renewal] = yield* sql<{ remote_ref: string }>`
        SELECT remote_ref FROM factory_steering_effects WHERE effect_key=${renewed.effectKey}`;
      yield* sql`UPDATE factory_steering_effects SET remote_ref=(
        SELECT remote_ref FROM factory_steering_effects WHERE effect_key=${card.effectKey}
      ) WHERE effect_key=${renewed.effectKey}`;
      const wrongReceipt = (yield* publisher.listByRequest(requestId))[1];
      assert.strictEqual(wrongReceipt?.state, "blocked");
      assert.isNull(wrongReceipt?.previewUrl);
      yield* sql`UPDATE factory_steering_effects SET remote_ref=${renewal!.remote_ref}
        WHERE effect_key=${renewed.effectKey}`;
      assert.strictEqual((yield* publisher.listByRequest(requestId))[1]?.state, "ready");
      assert.strictEqual(harness.web.deployCount(), 2);
      const mismatch = yield* Effect.flip(
        publisher.publish({ ...input, buildId: TrimmedNonEmptyString.make("other") }),
      );
      assert.strictEqual(mismatch.reason, "not_accepted");
      yield* sql`CREATE TABLE factory_requests(request_id TEXT PRIMARY KEY, intent_revision INTEGER)`;
      yield* sql`INSERT INTO factory_requests VALUES (${requestId}, 1)`;
      const superseded = yield* publisher.listByRequest(requestId);
      assert.strictEqual(superseded[1]?.state, "blocked");
      assert.isNull(superseded[1]?.previewUrl);
      const old = yield* publisher.getCard(renewed.cardId);
      assert.strictEqual(Option.getOrThrow(old).state, "blocked");
      assert.isNull(Option.getOrThrow(old).previewUrl);
      yield* sql`DELETE FROM factory_preview_cards WHERE card_id=${renewed.cardId}`;
      assert.strictEqual((yield* Effect.flip(publisher.publish(input))).reason, "stale_intent");
      assert.strictEqual(harness.web.deployCount(), 2);
      yield* sql`UPDATE factory_requests SET intent_revision=0`;
      assert.strictEqual((yield* publisher.publish(input)).state, "ready");
      yield* (yield* OutboundSenderRegistryPort).unregister("preview.web");
      const unavailable = yield* publisher.listByRequest(requestId);
      assert.strictEqual(unavailable[1]?.state, "blocked");
      assert.isNull(unavailable[1]?.previewUrl);
      for (const lostCard of [false, true]) {
        if (lostCard) {
          yield* sql`DELETE FROM factory_preview_cards WHERE card_id=${renewed.cardId}`;
          yield* (yield* OutboundSenderRegistryPort).unregister("preview.web");
        }
        const offline = yield* publisher.publish(input);
        assert.strictEqual(offline.state, "blocked");
        assert.isNull(offline.previewUrl);
        yield* registerWebPreviewSender(harness.web.transport);
        const restored = yield* publisher.publish(input);
        assert.strictEqual(restored.state, "ready");
        assert.strictEqual(restored.previewUrl, renewed.previewUrl);
        assert.strictEqual(harness.web.deployCount(), 2);
      }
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

it.effect.each([
  "android only",
  "ios proof",
  "compatible",
  "expired",
  "changed native code",
  "wrong receipt",
  "lost receipt",
  "different destination",
  "legacy mismatched URL",
  "legacy non-Expo URL",
  "other runtime receipt",
  "different build",
] as const)("pins a compatible OTA update to the confirmed device build (%s)", (scenario) => {
  const harness = makeHarness({ easTtlMs: 1_000 });
  return Effect.gen(function* () {
    const publisher = yield* PreviewPublisherService;
    const base = {
      requestId,
      runId,
      stepId,
      attemptId,
      fence: baseFence,
      testedHead: TrimmedNonEmptyString.make("head-client"),
      buildId: TrimmedNonEmptyString.make("build-client"),
      binaryProvenance: {
        environment: "simulator" as const,
        runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
        nativeFingerprint: TrimmedNonEmptyString.make("fp-client"),
        verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-client"),
      },
    };
    const device = yield* publisher.publish({ ...base, targetKind: "ios_device_build" });
    const approved = device.binaryProvenance.installableBinaryId;
    assert.isDefined(approved);
    if (scenario === "expired") yield* TestClock.adjust(Duration.millis(1_000));
    const stale =
      scenario === "lost receipt" ||
      scenario === "different destination" ||
      scenario === "legacy mismatched URL" ||
      scenario === "legacy non-Expo URL" ||
      scenario === "other runtime receipt" ||
      scenario === "different build";
    if (stale) {
      const sql = yield* SqlClient.SqlClient;
      if (scenario === "lost receipt") {
        yield* sql`UPDATE factory_steering_effects SET remote_ref=NULL WHERE effect_key=${device.effectKey}`;
      } else if (scenario === "legacy mismatched URL" || scenario === "legacy non-Expo URL") {
        const url =
          scenario === "legacy mismatched URL"
            ? "https://expo.dev/builds/wrong"
            : `https://other.example.test/builds/${approved}`;
        yield* sql`UPDATE factory_preview_cards SET preview_url=${url} WHERE card_id=${device.cardId}`;
        yield* sql`UPDATE factory_steering_effects SET remote_ref=json_set(remote_ref, '$.previewUrl', ${url}) WHERE effect_key=${device.effectKey}`;
      } else if (scenario === "other runtime receipt") {
        yield* sql`UPDATE factory_steering_effects SET remote_ref=json_set(remote_ref, '$.runtimeVersion', '2.0.0') WHERE effect_key=${device.effectKey}`;
      } else if (scenario === "different destination") {
        yield* sql`UPDATE factory_preview_cards SET preview_url='https://expo.dev/builds/wrong' WHERE card_id=${device.cardId}`;
      } else {
        yield* sql`UPDATE factory_preview_cards SET build_id='other' WHERE card_id=${device.cardId}`;
      }
    }
    const clients: Array<string | undefined> = [];
    const platforms: Array<string | undefined> = [];
    yield* registerEasPreviewSenders({
      ...harness.eas.transport,
      publishUpdate: (input) => {
        clients.push(input.payload.approvedBinaryId);
        platforms.push(input.payload.platform);
        return harness.eas.transport
          .publishUpdate(input)
          .pipe(
            Effect.map((result) =>
              scenario === "wrong receipt" && result._tag === "Confirmed"
                ? { ...result, record: { ...result.record, installableBinaryId: "other" } }
                : result,
            ),
          );
      },
    });
    const fingerprint =
      scenario === "changed native code"
        ? TrimmedNonEmptyString.make("fp-changed")
        : base.binaryProvenance.nativeFingerprint;
    if (scenario === "android only" || scenario === "ios proof") {
      yield* recordWebProof(
        harness,
        "head-update",
        "build-update",
        MINIMAL_PNG_BYTES,
        scenario === "android only" ? "android" : "ios",
      );
      const result = yield* Effect.result(
        publisher.publish(
          {
            ...base,
            targetKind: "eas_compatible_update",
            testedHead: TrimmedNonEmptyString.make("head-update"),
            buildId: TrimmedNonEmptyString.make("build-update"),
          },
          {
            enforceAcceptance: true,
            candidateProof: {
              viewerActorId: pm,
              producerAttemptId: attemptId,
              intentRevision: FactoryIntentRevision.make(0),
            },
          },
        ),
      );
      assert.deepStrictEqual(
        [result._tag, clients],
        scenario === "android only" ? ["Failure", []] : ["Success", [approved]],
      );
      if (scenario === "ios proof") assert.deepStrictEqual(platforms, ["ios"]);
      return;
    }
    const update = yield* publisher.publish(
      {
        ...base,
        targetKind: "eas_compatible_update",
        testedHead: TrimmedNonEmptyString.make("head-update"),
        buildId: TrimmedNonEmptyString.make("build-update"),
        binaryProvenance: {
          ...base.binaryProvenance,
          nativeFingerprint: fingerprint,
          installableBinaryId: TrimmedNonEmptyString.make("caller-selection"),
        },
      },
      scenario === "changed native code" ? { baseNativeFingerprint: fingerprint } : undefined,
    );
    if (stale) {
      const card = Option.getOrThrow(yield* publisher.getCard(device.cardId));
      assert.deepStrictEqual([card.state, card.previewUrl, clients], ["blocked", null, []]);
    }
    if (stale || scenario === "expired" || scenario === "changed native code") {
      assert.deepStrictEqual(clients, []);
      assert.strictEqual(update.state, "needs_fresh_binary");
    } else if (scenario === "wrong receipt") {
      assert.strictEqual(update.state, "submission_ambiguous");
      assert.isNull(update.previewUrl);
    } else {
      assert.deepStrictEqual(clients, [approved]);
      assert.strictEqual(update.state, "ready");
      assert.strictEqual(update.binaryProvenance.installableBinaryId, approved);
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect("uses the approved client from the OTA receipt on publish and recovery", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const publisher = yield* PreviewPublisherService;
    const sql = yield* SqlClient.SqlClient;
    const clientId = "approved-client";
    const channel = "review-checkout";
    yield* registerEasPreviewSenders({
      ...harness.eas.transport,
      lookupByReadbackKey: (input) => {
        if (input.payload.channel !== channel) return Effect.succeed({ _tag: "Unknown" } as const);
        return harness.eas.transport
          .lookupByReadbackKey(input)
          .pipe(
            Effect.map((result) =>
              result._tag === "Found"
                ? { ...result, record: { ...result.record, installableBinaryId: clientId } }
                : result,
            ),
          );
      },
      publishUpdate: (input) =>
        harness.eas.transport
          .publishUpdate(input)
          .pipe(
            Effect.map((result) =>
              result._tag === "Confirmed"
                ? { ...result, record: { ...result.record, installableBinaryId: clientId } }
                : result,
            ),
          ),
    });
    const fingerprint = TrimmedNonEmptyString.make("fp-ota");
    const publish = publisher.publish(
      {
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "eas_compatible_update",
        testedHead: TrimmedNonEmptyString.make("head-ota"),
        buildId: TrimmedNonEmptyString.make("build-ota"),
        binaryProvenance: {
          environment: "simulator",
          runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
          nativeFingerprint: fingerprint,
          verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-ota"),
        },
      },
      { baseNativeFingerprint: fingerprint, channel },
    );
    const card = yield* publish;
    assert.strictEqual(card.state, "ready");
    assert.strictEqual(card.binaryProvenance.installableBinaryId, clientId);
    yield* sql`UPDATE factory_preview_cards SET state='submission_ambiguous',
      remote_ref=NULL, preview_url=NULL, expires_at_ms=NULL, build_id='other' WHERE card_id=${card.cardId}`;
    const wrongBuild = yield* publisher.reconcile(card.cardId);
    assert.isFalse(wrongBuild.reconciled);
    assert.isNull(wrongBuild.card.previewUrl);
    yield* sql`UPDATE factory_preview_cards SET build_id=${card.buildId} WHERE card_id=${card.cardId}`;
    const retried = yield* publish;
    assert.strictEqual(retried.state, "ready");
    assert.strictEqual(retried.previewUrl, card.previewUrl);
    assert.strictEqual(retried.binaryProvenance.installableBinaryId, clientId);
    assert.strictEqual(harness.eas.submissionCount(), 1);
    yield* sql`DELETE FROM factory_preview_cards WHERE card_id=${card.cardId}`;
    const recovered = yield* publish;
    assert.strictEqual(recovered.binaryProvenance.installableBinaryId, clientId);
    assert.strictEqual(recovered.binaryProvenance.verifiedOnBinaryId, "sim-ota");
    assert.strictEqual(harness.eas.submissionCount(), 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "transitions to submission_ambiguous on EAS timeout and settles via reconcile(cardId) with zero duplicate submissions",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const publisher = yield* PreviewPublisherService;
      yield* TestClock.adjust(Duration.millis(5_000_000));

      harness.eas.setFailureMode("timeout_after_accept");

      const publish = publisher.publish({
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

      const card = yield* publish;
      const expectedReadbackKey = computeEasReadbackKey(card.effectKey);
      assert.strictEqual(card.state, "submission_ambiguous");
      assert.strictEqual(card.remoteRef, expectedReadbackKey);
      assert.include(card.edgeDetail ?? "", expectedReadbackKey);
      assert.strictEqual(harness.eas.submissionCount(expectedReadbackKey), 1);

      // The dispatcher can settle the send before the preview metadata becomes readable.
      yield* (yield* OutboundDispatcher.OutboundDispatcher).reconcile(card.effectKey);
      const eas = harness.eas.transport;
      yield* registerEasPreviewSenders({
        ...eas,
        lookupByReadbackKey: (input) =>
          eas.lookupByReadbackKey(input).pipe(
            Effect.map((found) =>
              found._tag === "Found"
                ? {
                    ...found,
                    record: {
                      ...found.record,
                      easId: "different",
                      installableBinaryId: "different",
                    },
                  }
                : found,
            ),
          ),
      });
      const mismatch = yield* publisher.reconcile(card.cardId);
      assert.isFalse(mismatch.reconciled);
      assert.strictEqual(mismatch.card.state, "submission_ambiguous");
      assert.isNull(mismatch.card.previewUrl);
      assert.strictEqual((yield* publish).state, "submission_ambiguous");
      const confirmedExpiry = harness.eas
        .recordsByReadbackKey()
        .get(expectedReadbackKey)!.expiresAtMs;
      yield* registerEasPreviewSenders({
        ...eas,
        lookupByReadbackKey: (input) =>
          eas.lookupByReadbackKey(input).pipe(
            Effect.map((found) =>
              found._tag === "Found"
                ? {
                    ...found,
                    record: {
                      ...found.record,
                      previewUrl: `https://expo.dev/accounts/org/projects/app/builds/${found.record.easId}`,
                      expiresAtMs: confirmedExpiry + 60_000,
                    },
                  }
                : found,
            ),
          ),
      });
      const reconciled = yield* publisher.reconcile(card.cardId);
      assert.isTrue(reconciled.reconciled);
      assert.strictEqual(reconciled.card.state, "ready");
      assert.strictEqual(reconciled.card.expiresAtMs, confirmedExpiry);
      assert.strictEqual(
        reconciled.card.previewUrl,
        harness.eas.recordsByReadbackKey().get(expectedReadbackKey)!.previewUrl,
      );
      assert.strictEqual(reconciled.card.binaryProvenance.verifiedOnBinaryId, "sim-binary-ambig");
      assert.isDefined(reconciled.card.binaryProvenance.installableBinaryId);
      assert.notStrictEqual(
        reconciled.card.binaryProvenance.installableBinaryId,
        "sim-binary-ambig",
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE factory_requests(request_id TEXT PRIMARY KEY, intent_revision INTEGER)`;
      yield* sql`INSERT INTO factory_requests VALUES (${requestId}, 1)`;
      const [stale] = yield* publisher.listByRequest(requestId);
      assert.strictEqual(stale?.state, "blocked");
      assert.isNull(stale?.previewUrl);
      assert.isNull(Option.getOrThrow(yield* publisher.getCard(card.cardId)).previewUrl);
      assert.isNull((yield* publisher.reconcile(card.cardId)).card.previewUrl);
      yield* TestClock.adjust(Duration.millis(confirmedExpiry - 5_000_000));
      const expired = Option.getOrThrow(yield* publisher.getCard(card.cardId));
      assert.strictEqual(expired.state, "link_expired");
      assert.isNull(expired.previewUrl);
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

      yield* recordWebProof(
        harness,
        TrimmedNonEmptyString.make("head-A"),
        TrimmedNonEmptyString.make("build-A"),
      );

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

      const matching: PreviewPublishInput = {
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
      };
      const candidate = {
        producerAttemptId: attemptId,
        intentRevision: FactoryIntentRevision.make(0),
        viewerActorId: pm,
      };
      for (const proof of [
        { ...candidate, viewerActorId: SteeringAuthorId.make("other") },
        { ...candidate, producerAttemptId: FactoryAttemptId.make("attempt:other") },
        { ...candidate, intentRevision: FactoryIntentRevision.make(1) },
      ]) {
        const rejected = yield* Effect.flip(publisher.publish(matching, { candidateProof: proof }));
        assert.strictEqual(rejected.reason, "not_accepted");
        assert.strictEqual(harness.web.deployCount(), 0);
      }
      const cardA = yield* publisher.publish(matching, { candidateProof: candidate });
      assert.strictEqual(cardA.state, "ready");
      yield* sql`CREATE TABLE factory_requests(request_id TEXT PRIMARY KEY, intent_revision INTEGER)`;
      yield* sql`INSERT INTO factory_requests VALUES (${requestId}, 0)`;
      const worker = (viewerActorId: SteeringAuthorId) =>
        publisher.publish(matching, {
          candidateProof: { producerAttemptId: attemptId, viewerActorId },
        });
      assert.strictEqual(
        (yield* Effect.flip(worker(SteeringAuthorId.make("other")))).reason,
        "not_accepted",
      );
      assert.strictEqual((yield* worker(pm)).cardId, cardA.cardId);
      assert.strictEqual(harness.web.deployCount(), 1);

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

      // A confirmed send can outlive its deployment. Losing the card must not revive the URL.
      yield* sql`DELETE FROM factory_preview_cards WHERE card_id = ${cardA.cardId}`;
      yield* registerWebPreviewSender(makeLoopbackWebPreviewTransport().transport);
      const unavailable = yield* publisher.publish({
        requestId,
        runId,
        stepId,
        attemptId,
        fence: baseFence,
        targetKind: "web_preview",
        testedHead: cardA.testedHead,
        buildId: cardA.buildId,
        binaryProvenance: cardA.binaryProvenance,
      });
      assert.strictEqual(unavailable.state, "blocked");
      assert.isNull(unavailable.previewUrl);
      assert.strictEqual(harness.web.deployCount(), 1);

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

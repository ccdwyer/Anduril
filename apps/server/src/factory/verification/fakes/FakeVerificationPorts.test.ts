// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes SHA-256 fixture digests in unit tests.
import * as NodeCrypto from "node:crypto";

import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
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
import {
  ArtifactBinding,
  ArtifactId,
  CriterionId,
  type CriterionSpec,
} from "@t3tools/contracts/factoryEvidence";
import { VerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import { PreviewCardId, type PreviewCard } from "@t3tools/contracts/factoryPreview";
import { SnapshotId } from "@t3tools/contracts/factorySnapshots";
import {
  SteeringAuthorId,
  SteeringDecisionId,
  SteeringEffectKey,
  type SteeringDecisionCard,
} from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import { layerFactoryEvidenceMediaRoute, layerFactorySnapshotMediaRoute } from "../../../http.ts";
import {
  getRegisteredTemplate,
  latestTemplate,
  listRegisteredTemplates,
  registerExternalTemplates,
} from "../../steering/templates/promptTemplates.ts";
import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { B2MediaGateway } from "../VerificationGateways.ts";
import { DecisionReadPort } from "../../evidence/decisions/DecisionReadPort.ts";
import { OutboundSenderRegistryPort } from "../../steering/OutboundSenderRegistryPort.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { PreviewStorePort } from "../../preview/PreviewStorePort.ts";
import { SnapshotStorePort } from "../../evidence/snapshots/SnapshotStorePort.ts";
import { VerdictPort } from "../../evidence/verdicts/VerdictPort.ts";
import {
  makeFakeArtifactStore,
  makeFakeB2Layer,
  makeFakeDecisionReadPort,
  makeFakeOutboundSenderRegistry,
  makeFakePluginHost,
  makeFakePreviewStore,
  makeFakeSnapshotStore,
  makeFakeVerdictPort,
} from "./FakeVerificationPorts.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:b2-wave0");
const RUN_ID = FactoryRunId.make("run:1");
const STEP_A = FactoryStepId.make("step:a");
const STEP_B = FactoryStepId.make("step:b");
const ATTEMPT_ID = FactoryAttemptId.make("att:1");
const PROJECT_ID = ProjectId.make("proj:demo");
const OWNER = SteeringAuthorId.make("environment-owner");
const OUTSIDER = SteeringAuthorId.make("outsider");
const REV_1 = FactoryIntentRevision.make(1);

const makeCriterion = (
  id: string,
  platform: "web" | "ios",
  stepId: FactoryStepId,
): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: REV_1,
  platform,
  title: TrimmedNonEmptyString.make(`Criterion ${id}`),
  expectationText: TrimmedNonEmptyString.make(`Expectation for ${id}`),
  textSha256: sha256(new TextEncoder().encode(`Expectation for ${id}`)),
  scopeStepIds: [stepId],
  createdAtMs: 1_700_000_000_000,
});

describe("B2 Wave 0 contracts and FakeB2Ports", () => {
  it("enforces distinct branded IDs and all 8 required ArtifactBinding fields", () => {
    const bytes = new TextEncoder().encode("png-bytes");
    const validBinding = {
      buildId: "build-123",
      headRevision: "79fd5ed430aeca72bc5ce211581074f00fccdb71",
      attemptId: ATTEMPT_ID,
      criterionId: CriterionId.make("crit:1"),
      toolCallId: "tool-call-1",
      contentSha256: sha256(bytes),
      intentRevision: REV_1,
      viewers: [OWNER],
    };

    const decodeBinding = Schema.decodeUnknownExit(ArtifactBinding);
    assert.isTrue(Exit.isSuccess(decodeBinding(validBinding)));

    // Dropping or emptying each of the 8 required fields must be rejected.
    const requiredKeys = [
      "buildId",
      "headRevision",
      "attemptId",
      "criterionId",
      "toolCallId",
      "contentSha256",
      "intentRevision",
      "viewers",
    ] as const;

    for (const key of requiredKeys) {
      const missing = { ...validBinding };
      delete (missing as Record<string, unknown>)[key];
      assert.isTrue(
        Exit.isFailure(decodeBinding(missing)),
        `Expected missing ${key} to fail ArtifactBinding decode`,
      );
    }

    // Empty viewers array and non-64-hex sha256 must fail.
    assert.isTrue(Exit.isFailure(decodeBinding({ ...validBinding, viewers: [] })));
    assert.isTrue(Exit.isFailure(decodeBinding({ ...validBinding, contentSha256: "not-a-sha" })));

    // Type-level check: SnapshotId is not assignable to ArtifactId.
    const snapshotId: SnapshotId = SnapshotId.make("snap:1");
    const artifactId: ArtifactId = ArtifactId.make("art:1");
    // @ts-expect-error SnapshotId carries brand FactorySnapshotId, distinct from FactoryArtifactId
    const _forbiddenAssign: ArtifactId = snapshotId;
    assert.notStrictEqual(_forbiddenAssign, artifactId);
  });

  it("validates portable Web and iOS VerifierPresetConfig schemas", () => {
    const decodePreset = Schema.decodeUnknownExit(VerifierPresetConfig);
    assert.isTrue(
      Exit.isSuccess(
        decodePreset({
          schemaVersion: 1,
          presetId: "react-web-vite",
          platform: "web",
          buildCommand: "npm ci && npm run build",
          previewCommand: "npx vite preview --host 127.0.0.1 --port 4173",
          targetUrl: "http://127.0.0.1:4173",
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      ),
    );
    assert.isTrue(
      Exit.isSuccess(
        decodePreset({
          schemaVersion: 1,
          presetId: "expo-ios-blank",
          platform: "ios",
          buildCommand: "npx expo prebuild && xcodebuild -scheme app -sdk iphonesimulator",
          bundleId: "com.example.blank",
          appLinkSchemes: ["blankapp"],
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      ),
    );
  });

  it.effect(
    "enforces viewer ACL, SHA-256 verification, and scoped invalidation on artifacts",
    () => {
      const { layer } = makeFakeB2Layer();
      return Effect.gen(function* () {
        const store = yield* ArtifactStorePort;
        const bytes = new TextEncoder().encode("verified-dom");
        const binding = {
          buildId: TrimmedNonEmptyString.make("build-1"),
          headRevision: TrimmedNonEmptyString.make("abc123"),
          attemptId: ATTEMPT_ID,
          criterionId: CriterionId.make("crit:a"),
          toolCallId: TrimmedNonEmptyString.make("call-1"),
          contentSha256: sha256(bytes),
          intentRevision: REV_1,
          viewers: [OWNER] as const,
        };

        const badSha = yield* Effect.flip(
          store.record({
            requestId: REQUEST_ID,
            runId: RUN_ID,
            stepId: STEP_A,
            kind: "dom_snapshot",
            mimeType: "text/html",
            binding: { ...binding, contentSha256: "0".repeat(64) },
            bytes,
          }),
        );
        assert.strictEqual(badSha.reason, "sha256_mismatch");

        const artA = yield* store.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "dom_snapshot",
          mimeType: "text/html",
          binding,
          bytes,
        });
        const artB = yield* store.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_B,
          kind: "screenshot",
          mimeType: "image/png",
          binding: { ...binding, criterionId: CriterionId.make("crit:b") },
          bytes,
        });

        const forbidden = yield* Effect.flip(store.get(artA.artifactId, OUTSIDER));
        assert.strictEqual(forbidden.reason, "not_permitted");

        const listedForOutsider = yield* store.listByRequest(REQUEST_ID, OUTSIDER);
        assert.strictEqual(listedForOutsider.length, 0);

        const invalidated = yield* store.invalidateForSteps({
          requestId: REQUEST_ID,
          stepIds: [STEP_A],
          commandId: CommandId.make("cmd:steer-1"),
        });
        assert.strictEqual(invalidated, 1);

        const fetchedA = yield* store.get(artA.artifactId, OWNER);
        const fetchedB = yield* store.get(artB.artifactId, OWNER);
        assert.isTrue(Option.isSome(fetchedA) && fetchedA.value.valid === false);
        assert.isTrue(Option.isSome(fetchedB) && fetchedB.value.valid === true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "enforces N7 verdict rules, zero-execution blocking, and exception waiver authority",
    () => {
      const { layer } = makeFakeB2Layer();
      return Effect.gen(function* () {
        const artifacts = yield* ArtifactStorePort;
        const verdicts = yield* VerdictPort;

        const crit1 = makeCriterion("crit:1", "web", STEP_A);
        const crit2 = makeCriterion("crit:2", "web", STEP_B);
        yield* verdicts.freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: REV_1,
          criteria: [crit1, crit2],
        });

        // Zero-execution check produces `blocked` and `accepted: false`.
        const unexecuted = yield* verdicts.submit({
          criterionId: crit1.criterionId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          attemptId: ATTEMPT_ID,
          intentRevision: REV_1,
          pluginName: "factory.verifier.web",
          pluginVersion: "1.0.0",
          verdict: "pass",
          executed: false,
          expectedSummary: "Header renders",
          observedSummary: "Not executed",
          artifactIds: [],
        });
        assert.strictEqual(unexecuted.verdict, "blocked");
        assert.strictEqual(unexecuted.blockedCause, "no_check_executed");

        const beforeEval = yield* verdicts.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          intentRevision: REV_1,
        });
        assert.isFalse(beforeEval.acceptance.accepted);
        assert.strictEqual(beforeEval.accounting.blocked, 2);

        // Passing requires a valid verification artifact (ambient snapshots fail lookup).
        const fakeAmbientRef = ArtifactId.make("snap:ambient-1");
        const rejectedAmbient = yield* Effect.flip(
          verdicts.submit({
            criterionId: crit1.criterionId,
            requestId: REQUEST_ID,
            runId: RUN_ID,
            attemptId: ATTEMPT_ID,
            intentRevision: REV_1,
            pluginName: "factory.verifier.web",
            pluginVersion: "1.0.0",
            verdict: "pass",
            executed: true,
            expectedSummary: "Header renders",
            observedSummary: "Header rendered",
            artifactIds: [fakeAmbientRef],
          }),
        );
        assert.strictEqual(rejectedAmbient.reason, "artifact_not_found_in_verification_store");

        const bytes = new TextEncoder().encode("proof-png");
        const art1 = yield* artifacts.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "image/png",
          binding: {
            buildId: TrimmedNonEmptyString.make("build-1"),
            headRevision: TrimmedNonEmptyString.make("head-1"),
            attemptId: ATTEMPT_ID,
            criterionId: crit1.criterionId,
            toolCallId: TrimmedNonEmptyString.make("tool-1"),
            contentSha256: sha256(bytes),
            intentRevision: REV_1,
            viewers: [OWNER],
          },
          bytes,
        });

        yield* verdicts.submit({
          criterionId: crit1.criterionId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          attemptId: ATTEMPT_ID,
          intentRevision: REV_1,
          pluginName: "factory.verifier.web",
          pluginVersion: "1.0.0",
          verdict: "pass",
          executed: true,
          expectedSummary: "Header renders",
          observedSummary: "Header rendered",
          artifactIds: [art1.artifactId],
        });

        // Only projectOwner may grant an exception.
        const deniedWaiver = yield* Effect.flip(
          verdicts.grantException({
            commandId: CommandId.make("cmd:waive-1"),
            requestId: REQUEST_ID,
            runId: RUN_ID,
            criterionId: crit2.criterionId,
            actor: OUTSIDER,
            decisionId: SteeringDecisionId.make("dec:waiver-1"),
            rationale: "Not owner",
            alternativesConsidered: [],
          }),
        );
        assert.strictEqual(deniedWaiver.reason, "owner_required");

        yield* verdicts.grantException({
          commandId: CommandId.make("cmd:waive-2"),
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit2.criterionId,
          actor: OWNER,
          decisionId: SteeringDecisionId.make("dec:waiver-2"),
          rationale: "Approved temporary waiver",
          alternativesConsidered: ["Wait for upstream fix"],
        });

        const acceptedEval = yield* verdicts.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          intentRevision: REV_1,
        });
        assert.isTrue(acceptedEval.acceptance.accepted);
        assert.deepStrictEqual(acceptedEval.accounting, {
          total: 2,
          executed: 1,
          passed: 1,
          failed: 0,
          blocked: 0,
          excepted: 1,
        });

        // R13 scored runs disallow exceptions.
        const scoredEval = yield* verdicts.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          intentRevision: REV_1,
          disallowExceptions: true,
        });
        assert.isFalse(scoredEval.acceptance.accepted);

        // Disabling a verifier platform blocks acceptance.
        const disabledEval = yield* verdicts.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          intentRevision: REV_1,
          disabledPlatforms: ["web"],
        });
        assert.isFalse(disabledEval.acceptance.accepted);
        assert.strictEqual(disabledEval.accounting.blocked, 2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "enforces ambient snapshot bounds, dedup, pause, off-switch, and retention sweep",
    () => {
      const { layer } = makeFakeB2Layer();
      return Effect.gen(function* () {
        const snapshots = yield* SnapshotStorePort;
        yield* snapshots.setProjectCaptureEnabled({
          projectId: PROJECT_ID,
          enabled: true,
          maxFrames: 2,
          maxBytes: 1024,
          retentionDays: 7,
        });

        const frame1 = new TextEncoder().encode("frame-1");
        const r1 = yield* snapshots.recordFrame({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          projectId: PROJECT_ID,
          trigger: "interaction",
          sourceIdentity: "window:vite-preview",
          mimeType: "image/png",
          bytes: frame1,
          capturedAtMs: 1_000,
        });
        assert.strictEqual(r1._tag, "Recorded");

        // Consecutive duplicate frame is skipped.
        const dup = yield* snapshots.recordFrame({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          projectId: PROJECT_ID,
          trigger: "sampler_30s",
          sourceIdentity: "window:vite-preview",
          mimeType: "image/png",
          bytes: frame1,
          capturedAtMs: 31_000,
        });
        assert.strictEqual(dup._tag, "Duplicate");

        // Sensitive surface pauses without throwing.
        const sensitive = yield* snapshots.recordFrame({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          projectId: PROJECT_ID,
          trigger: "sampler_30s",
          sourceIdentity: "window:1Password-unlock",
          mimeType: "image/png",
          bytes: new TextEncoder().encode("secret"),
          capturedAtMs: 61_000,
        });
        assert.deepStrictEqual(sensitive, { _tag: "Skipped", reason: "sensitive_surface" });

        // Second distinct frame fills maxFrames=2; third hits bounds_reached.
        const r2 = yield* snapshots.recordFrame({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          projectId: PROJECT_ID,
          trigger: "sampler_30s",
          sourceIdentity: "window:vite-preview",
          mimeType: "image/png",
          bytes: new TextEncoder().encode("frame-2"),
          capturedAtMs: 91_000,
        });
        assert.strictEqual(r2._tag, "Recorded");

        const r3 = yield* snapshots.recordFrame({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          projectId: PROJECT_ID,
          trigger: "sampler_30s",
          sourceIdentity: "window:vite-preview",
          mimeType: "image/png",
          bytes: new TextEncoder().encode("frame-3"),
          capturedAtMs: 121_000,
        });
        assert.deepStrictEqual(r3, { _tag: "Skipped", reason: "bounds_reached" });

        // Retention sweep removes expired frames after 7 days.
        const swept = yield* snapshots.sweepExpired(1_000 + 8 * 86_400_000);
        assert.strictEqual(swept.deletedSnapshots, 2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "exercises plugin host, preview store, decision read port, and outbound sender registry",
    () => {
      const { layer, handles } = makeFakeB2Layer();
      return Effect.gen(function* () {
        const plugins = yield* PluginHostPort;
        const previews = yield* PreviewStorePort;
        const decisions = yield* DecisionReadPort;
        const registry = yield* OutboundSenderRegistryPort;

        yield* plugins.registerPlugin({
          name: TrimmedNonEmptyString.make("factory.verifier.web"),
          version: TrimmedNonEmptyString.make("1.0.0"),
          kind: "verifier",
          capabilities: [TrimmedNonEmptyString.make("browser.chromium")],
          secretNames: [],
          configSchema: {},
        });
        yield* plugins.bindProject({
          projectId: PROJECT_ID,
          pluginName: "factory.verifier.web",
          config: { targetUrl: "http://127.0.0.1:4173" },
        });
        assert.isTrue(yield* plugins.isEnabled(PROJECT_ID, "factory.verifier.web"));
        yield* plugins.setEnabled(PROJECT_ID, "factory.verifier.web", false);
        assert.isFalse(yield* plugins.isEnabled(PROJECT_ID, "factory.verifier.web"));

        const card: PreviewCard = {
          cardId: PreviewCardId.make("preview:1"),
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          intentRevision: REV_1,
          artifactKind: "ios_device_build",
          artifactIdentity: TrimmedNonEmptyString.make("eas-build-1"),
          testedHead: TrimmedNonEmptyString.make("79fd5ed430aeca72bc5ce211581074f00fccdb71"),
          buildId: TrimmedNonEmptyString.make("build-1"),
          binaryProvenance: {
            environment: "device",
            runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
            nativeFingerprint: TrimmedNonEmptyString.make("fp-1"),
            verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-1"),
            installableBinaryId: TrimmedNonEmptyString.make("device-binary-1"),
          },
          effectKey: SteeringEffectKey.make("effect:preview:1"),
          state: "submission_ambiguous",
          remoteRef: null,
          previewUrl: null,
          expiresAtMs: null,
          edgeDetail: "Timed out awaiting EAS receipt",
          createdAtMs: 1_000,
          updatedAtMs: 1_000,
        };
        yield* previews.upsertCard(card);
        const updated = yield* previews.markEdgeState({
          cardId: card.cardId,
          state: "ready",
          detail: null,
          remoteRef: "eas-build-1",
          previewUrl: "https://expo.dev/builds/eas-build-1",
        });
        assert.strictEqual(updated.state, "ready");
        assert.strictEqual(updated.binaryProvenance.verifiedOnBinaryId, "sim-binary-1");
        assert.strictEqual(updated.binaryProvenance.installableBinaryId, "device-binary-1");

        const decisionCard: SteeringDecisionCard = {
          decisionId: SteeringDecisionId.make("dec:1"),
          requestId: REQUEST_ID,
          projectId: PROJECT_ID,
          stepId: STEP_A,
          sourceThreadId: ThreadId.make("thread:1"),
          title: TrimmedNonEmptyString.make("Approve preview deployment"),
          owner: OWNER,
          permittedActions: ["approve", "reject"],
          scopeStepIds: [STEP_A],
          binding: {
            intentRevision: REV_1,
            headRevision: TrimmedNonEmptyString.make("head-1"),
            build: TrimmedNonEmptyString.make("build-1"),
          },
          supersedes: null,
        };
        handles.decisions.seedCard(decisionCard);
        const settled = yield* decisions.decide({
          commandId: CommandId.make("cmd:dec-1"),
          decisionId: decisionCard.decisionId,
          actor: OWNER,
          action: "approve",
          seenBinding: decisionCard.binding,
          rationale: "Verified on simulator and device",
          alternativesConsidered: ["Hold for another cycle"],
        });
        assert.isFalse(settled.duplicate);
        assert.isTrue(settled.decision.approvalValid);

        yield* registry.register({
          effectType: "preview.web",
          capabilities: { idempotent: true, readback: true },
          send: () => Effect.succeed({ _tag: "Confirmed", remoteRef: "deploy-1" }),
          readback: () => Effect.succeed({ _tag: "Sent", remoteRef: "deploy-1" }),
        });
        assert.deepStrictEqual(registry.sender.capabilities("preview.web"), {
          idempotent: true,
          readback: true,
        });
        const sent = yield* registry.sender.send({
          effectKey: SteeringEffectKey.make("eff:web:1"),
          effectType: "preview.web",
          requestId: REQUEST_ID,
          stepId: STEP_A,
          payload: JSON.stringify({
            fence: {
              leaseFence: FactoryLeaseFence.make(1),
              emitterId: FactoryEmitterId.make("em:1"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              turnEpoch: FactoryTurnEpoch.make(1),
            },
          }),
        });
        assert.deepStrictEqual(sent, { _tag: "Confirmed", remoteRef: "deploy-1" });
      }).pipe(Effect.provide(layer));
    },
  );

  it("supports standalone fake port constructors and external prompt template registration", () => {
    const standaloneArtifacts = makeFakeArtifactStore();
    assert.deepStrictEqual(standaloneArtifacts.snapshot(), []);
    assert.isDefined(makeFakeVerdictPort({ artifacts: standaloneArtifacts }));
    assert.isDefined(makeFakeSnapshotStore());
    assert.isDefined(makeFakePluginHost());
    assert.isDefined(makeFakePreviewStore());
    assert.isDefined(makeFakeDecisionReadPort());
    assert.isDefined(makeFakeOutboundSenderRegistry());

    const template = {
      id: "verifier" as const,
      version: 2,
      body: "Verify {{requestId}} strictly against frozen criteria.",
    };
    registerExternalTemplates([template]);
    registerExternalTemplates([template]); // idempotent
    assert.deepStrictEqual(getRegisteredTemplate("verifier@2"), template);
    assert.deepStrictEqual(latestTemplate("verifier"), template);
    assert.isTrue(listRegisteredTemplates().some((item) => item.id === "verifier"));
    assert.throws(() =>
      registerExternalTemplates([{ ...template, body: "Mutated verifier body" }]),
    );
  });

  it.effect("serves B2 evidence and ambient snapshot media routes with security headers", () =>
    Effect.gen(function* () {
      const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("sess:1"),
            subject: "user:owner",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationReadScope],
          }),
      });
      const evidenceBytes = new TextEncoder().encode("evidence-png");
      const snapshotBytes = new TextEncoder().encode("ambient-png");
      const mediaLayer = Layer.succeed(
        B2MediaGateway,
        B2MediaGateway.of({
          readEvidenceArtifact: (artifactId) =>
            Effect.succeed(
              artifactId === ArtifactId.make("art:ok")
                ? { _tag: "Ok", bytes: evidenceBytes, mimeType: "image/png" }
                : artifactId === ArtifactId.make("art:denied")
                  ? { _tag: "Forbidden", message: "Viewer not permitted." }
                  : { _tag: "NotFound", message: "Not found." },
            ),
          readAmbientSnapshot: (snapshotId) =>
            Effect.succeed(
              snapshotId === SnapshotId.make("snap:ok")
                ? { _tag: "Ok", bytes: snapshotBytes, mimeType: "image/png" }
                : { _tag: "NotFound", message: "Not found." },
            ),
        }),
      );

      const routes = Layer.mergeAll(
        layerFactoryEvidenceMediaRoute,
        layerFactorySnapshotMediaRoute,
      ).pipe(Layer.provideMerge(Layer.mergeAll(authLayer, mediaLayer)));

      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      try {
        const okEvidence = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/factory/evidence/art%3Aok/content")),
        );
        assert.strictEqual(okEvidence.status, 200);
        assert.strictEqual(okEvidence.headers.get("cache-control"), "private, no-store");
        assert.strictEqual(okEvidence.headers.get("x-content-type-options"), "nosniff");

        const deniedEvidence = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/factory/evidence/art%3Adenied/content")),
        );
        assert.strictEqual(deniedEvidence.status, 403);

        const okSnapshot = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/factory/snapshots/snap%3Aok/content")),
        );
        assert.strictEqual(okSnapshot.status, 200);
        assert.strictEqual(okSnapshot.headers.get("x-factory-evidence-store"), "ambient");
        assert.strictEqual(okSnapshot.headers.get("cache-control"), "private, no-store");
        assert.strictEqual(okSnapshot.headers.get("x-content-type-options"), "nosniff");
      } finally {
        yield* Effect.promise(() => dispose());
      }
    }),
  );
});

// oxlint-disable effecttsgo/node-builtin-import -- Ephemeral loopback HTTP server, temp stateDir, and SHA-256 hashes for real SQLite E2E integration tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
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
import { ArtifactId, CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import { SnapshotId } from "@t3tools/contracts/factorySnapshots";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as ArtifactHttpHandler from "../evidence/artifacts/ArtifactHttpHandler.ts";
import * as DecisionRpc from "../evidence/decisions/DecisionRpc.ts";
import { ANDROID_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/android/manifest.ts";
import { IOS_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/ios/manifest.ts";
import {
  WEB_VERIFIER_MANIFEST,
  WEB_VERIFIER_PLUGIN_NAME,
} from "../plugins/verifiers/web/manifest.ts";
import { layerLiveWebAccountProvider } from "../plugins/verifiers/web/WebAccountProvider.ts";
import { layerHttpDomWebBrowserDriver } from "../plugins/verifiers/web/WebBrowserDriver.ts";
import * as WebVerifierPlugin from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import { computeEasReadbackKey, makeLoopbackEasTransport } from "../preview/EasPreviewSender.ts";
import * as PreviewPublisherService from "../preview/PreviewPublisherService.ts";
import { makeLoopbackWebPreviewTransport } from "../preview/WebPreviewSender.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as SteeringClassification from "../steering/SteeringClassification.ts";
import * as SteeringClassifierModel from "../steering/SteeringClassifierModel.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as SteeringReceipts from "../steering/SteeringReceipts.ts";
import { getRegisteredTemplate } from "../steering/templates/promptTemplates.ts";
import * as FakeSteeringClassifierModel from "../steering/testing/FakeSteeringClassifierModel.ts";
import { hasPendingB2Migrations, runB2Migrations } from "./VerificationMigrations.ts";
import * as B2Runtime from "./VerificationRuntime.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { B2MediaGateway, B2RpcGateway, type B2RpcSession } from "./VerificationGateways.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { SnapshotStorePort } from "../evidence/snapshots/SnapshotStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";

const sha256Text = (text: string) =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const sha256Bytes = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const OWNER = SteeringAuthorId.make("environment-owner");
const OWNER_SESSION: B2RpcSession = {
  subject: "user:owner",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const READ_ONLY_SESSION: B2RpcSession = {
  subject: "user:observer",
  scopes: [AuthOrchestrationReadScope],
};

const HEAD_REV = TrimmedNonEmptyString.make("0123456789abcdef0123456789abcdef01234567");
const BUILD_ID = TrimmedNonEmptyString.make("web-build:b2-e2e-0001");
const BASE_NATIVE_FP = TrimmedNonEmptyString.make(sha256Text("native-base-v1"));
const CHANGED_NATIVE_FP = TrimmedNonEmptyString.make(sha256Text("native-changed-v2"));

const makeWebCriterion = (input: {
  readonly id: string;
  readonly requestId: FactoryRequestId;
  readonly intentRevision: FactoryIntentRevision;
  readonly stepId: FactoryStepId;
  readonly title: string;
  readonly expectationText: string;
}): CriterionSpec => ({
  criterionId: CriterionId.make(input.id),
  requestId: input.requestId,
  intentRevision: input.intentRevision,
  platform: "web",
  title: TrimmedNonEmptyString.make(input.title),
  expectationText: TrimmedNonEmptyString.make(input.expectationText),
  textSha256: sha256Text(input.expectationText),
  scopeStepIds: [input.stepId],
  createdAtMs: 1_700_000_000_000,
});

const PUBLIC_WEB_PRESET = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("react-web-vite"),
  platform: "web",
  buildCommand: TrimmedNonEmptyString.make("npm run build"),
  previewCommand: TrimmedNonEmptyString.make("npx vite preview --host 127.0.0.1 --port 4173"),
  targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
  browserDriver: "chromium",
  headless: true,
  viewport: { width: 1280, height: 800 },
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 15_000,
} satisfies WebVerifierPresetConfig;

const makeServerConfigLayer = (stateDir: string) =>
  Layer.succeed(ServerConfig.ServerConfig, {
    stateDir,
  } as unknown as ServerConfig.ServerConfig["Service"]);

describe("Milestone B2 Wave 2 end-to-end integration", () => {
  it.effect(
    "runs all migrations idempotently and exercises B2Runtime end-to-end across evidence, snapshots, plugins, previews, invalidation, and decisions",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-b2-e2e-"));
      const webTransport = makeLoopbackWebPreviewTransport({
        baseUrl: "http://127.0.0.1:4173",
      });
      const easTransport = makeLoopbackEasTransport({
        baseUrl: "https://expo.dev/accounts/factory/projects/e2e",
      });

      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const platformLayer = Layer.mergeAll(
        sqliteLayer,
        NodeServices.layer,
        makeServerConfigLayer(stateDir),
      );
      const migrationsLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(sqliteLayer));

      const b2Layer = B2Runtime.layerWith({
        webPreviewTransport: webTransport.transport,
        easTransport: easTransport.transport,
      }).pipe(Layer.provide(migrationsLayer));

      const steeringCoordinatorLayer = SteeringCoordinatorAdapter.layer.pipe(
        Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, SteeringIdentity.layer)),
      );
      const steeringDecisionsLayer = SteeringDecisions.layer.pipe(
        Layer.provide(steeringCoordinatorLayer),
      );
      const drainControlLayer = FactoryDrainControl.layer.pipe(
        Layer.provide(steeringCoordinatorLayer),
      );

      const classifierModelLayer = Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(() =>
          Effect.succeed({
            classification: "material",
            confidence: 0.98,
            affectedStepIds: [FactoryStepId.make("step:web-verify")],
            constraints: [],
          }),
        ),
      );

      const steeringClassificationLayer = Layer.mergeAll(
        SteeringClassification.layer,
        SteeringReceipts.layer,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            b2Layer,
            classifierModelLayer,
            drainControlLayer,
            steeringCoordinatorLayer,
          ),
        ),
      );

      const webVerifierLayer = WebVerifierPlugin.layer.pipe(
        Layer.provide(b2Layer),
        Layer.provide(layerHttpDomWebBrowserDriver),
        Layer.provide(layerLiveWebAccountProvider),
        Layer.provide(
          WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
          })),
        ),
      );

      const testLayer = Layer.mergeAll(
        migrationsLayer,
        FactoryCoordinator.layer,
        SteeringIdentity.layer,
        steeringDecisionsLayer,
        b2Layer,
        steeringClassificationLayer,
        webVerifierLayer,
      ).pipe(Layer.provideMerge(platformLayer));

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const rpc = yield* B2RpcGateway;
        const media = yield* B2MediaGateway;
        const artifacts = yield* ArtifactStorePort;
        const verdicts = yield* VerdictPort;
        const snapshots = yield* SnapshotStorePort;
        const plugins = yield* PluginHostPort;
        const artifactHttp = yield* ArtifactHttpHandler.ArtifactHttpHandler;
        const previews = yield* PreviewPublisherService.PreviewPublisherService;
        const decisions = yield* SteeringDecisions.SteeringDecisions;
        const decisionRpc = yield* DecisionRpc.DecisionRpc;
        const receipts = yield* SteeringReceipts.SteeringReceipts;
        const classification = yield* SteeringClassification.SteeringClassification;
        const webVerifier = yield* WebVerifierPlugin.WebVerifierPlugin;

        // 1. Migrations ledger verification & idempotency (+ query_only safe)
        assert.isFalse(yield* hasPendingB2Migrations());
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runB2Migrations(), []);
        assert.deepStrictEqual(yield* runMigrations(), []);

        const ledgerTables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name IN (
              'factory_evidence_sql_migrations',
              'factory_snapshot_sql_migrations',
              'factory_plugin_sql_migrations',
              'factory_preview_sql_migrations',
              'factory_steering_sql_migrations'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          ledgerTables.map((row) => row.name),
          [
            "factory_evidence_sql_migrations",
            "factory_plugin_sql_migrations",
            "factory_preview_sql_migrations",
            "factory_snapshot_sql_migrations",
            "factory_steering_sql_migrations",
          ],
        );

        // Verify SteeringMigrations #38 (readback_key) & #39 (decision request index) are present.
        const steeringMigrationIds = yield* sql<{ readonly migration_id: number }>`
          SELECT migration_id FROM factory_steering_sql_migrations
          WHERE migration_id IN (38, 39)
          ORDER BY migration_id ASC
        `;
        assert.deepStrictEqual(
          steeringMigrationIds.map((row) => row.migration_id),
          [38, 39],
        );

        // 2. B2-4 prompt templates + built-in verifier plugins registered
        assert.isDefined(getRegisteredTemplate("reviewer@1"));
        assert.isDefined(getRegisteredTemplate("verifier@1"));
        assert.isDefined(getRegisteredTemplate("planner@1"));

        const pluginList = yield* rpc.listPlugins({ kind: "verifier" }, OWNER_SESSION);
        const pluginNames = pluginList.plugins.map((manifest) => manifest.name);
        assert.include(pluginNames, WEB_VERIFIER_PLUGIN_NAME);
        assert.include(pluginNames, IOS_VERIFIER_PLUGIN_NAME);
        assert.include(pluginNames, ANDROID_VERIFIER_PLUGIN_NAME);
        assert.strictEqual((yield* plugins.listPlugins({ kind: "verifier" })).length, 3);

        // 3. WebVerifierPlugin against live loopback HTTP server -> 8-binding artifacts + acceptance
        const requestId = FactoryRequestId.make("req:b2-e2e");
        const runId = FactoryRunId.make("run:b2-e2e-1");
        const stepVerify = FactoryStepId.make("step:web-verify");
        const stepUnaffected = FactoryStepId.make("step:docs-unaffected");
        const attemptVerify = FactoryAttemptId.make("attempt:web-verify-1");
        const attemptUnaffected = FactoryAttemptId.make("attempt:docs-1");
        const projectId = ProjectId.make("proj:b2-e2e");
        const emitterId = FactoryEmitterId.make("runner:b2-e2e");

        const leaseFence = yield* coordinator.registerAttempt({
          requestId,
          runId,
          stepId: stepVerify,
          parentStepId: null,
          attemptId: attemptVerify,
          label: "Verify web surface",
        });
        yield* coordinator.bindEmitter({ attemptId: attemptVerify, emitterId });
        yield* coordinator.openEmitterEpoch(emitterId, (emitterEpoch) => ({
          eventId: FactoryEventId.make("evt:b2-e2e:handshake"),
          requestId,
          runId,
          stepId: stepVerify,
          attemptId: attemptVerify,
          turnEpoch: null,
          leaseFence,
          emitterId,
          emitterEpoch,
          sourceSeq: 0,
          observedAt: 1_700_000_000_000,
          replayed: false,
          kind: "liveness",
          label: "Runner connected",
          payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        }));
        const turnEpoch = yield* coordinator.beginTurn(attemptVerify);
        const fence = {
          leaseFence,
          emitterId,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          turnEpoch,
        };

        yield* coordinator.registerAttempt({
          requestId,
          runId,
          stepId: stepUnaffected,
          parentStepId: null,
          attemptId: attemptUnaffected,
          label: "Unaffected step",
        });

        const server = NodeHttp.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(
            "<html><head><title>B2 E2E App</title></head><body><h1>Checkout Total: $42.00</h1></body></html>",
          );
        });
        const port = yield* Effect.tryPromise({
          try: () =>
            new Promise<number>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => {
                const addr = server.address();
                if (addr !== null && typeof addr === "object") {
                  resolve(addr.port);
                } else {
                  reject(new Error("Failed to bind loopback HTTP port"));
                }
              });
            }),
          catch: (cause) =>
            new WebVerifierPlugin.WebVerifierError({
              reason: "target_inspection_failed",
              message: String(cause),
            }),
        });

        try {
          const initialRev = yield* coordinator.currentIntentRevision(requestId);
          assert.strictEqual(initialRev, 0);

          const critVerify = makeWebCriterion({
            id: "crit:web:total",
            requestId,
            intentRevision: initialRev,
            stepId: stepVerify,
            title: "Checkout total renders",
            expectationText: "Page displays 'Checkout Total: $42.00'",
          });
          const critUnaffected = makeWebCriterion({
            id: "crit:docs:unaffected",
            requestId,
            intentRevision: initialRev,
            stepId: stepUnaffected,
            title: "Unaffected criterion",
            expectationText: "Page displays 'B2 E2E App'",
          });

          yield* verdicts.freezeCriteria({
            requestId,
            intentRevision: initialRev,
            criteria: [critVerify, critUnaffected],
          });

          yield* plugins.bindProject({
            projectId,
            pluginName: WEB_VERIFIER_PLUGIN_NAME,
            enabled: true,
            config: PUBLIC_WEB_PRESET,
          });
          yield* sql`CREATE TRIGGER pause_verifier AFTER INSERT ON factory_steering_template_uses
            BEGIN INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('freeze','open','owner','owner','now','test'); END`;
          let launches = 0;
          const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
          const held = yield* pipeline.runVerificationForAttempt({
            requestId,
            runId,
            projectId,
            stepId: stepVerify,
            attemptId: attemptVerify,
            intentRevision: initialRev,
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
            repoPath: "/workspace/b2-e2e",
            viewers: [OWNER],
            runners: [
              {
                manifest: WEB_VERIFIER_MANIFEST,
                run: () => {
                  launches++;
                  return Effect.die("Unexpected verifier launch during freeze");
                },
              },
            ],
          });
          assert.strictEqual(launches, 0);
          assert.isTrue(held.skipped);
          assert.strictEqual(held.reason, "frozen");
          assert.isEmpty(held.launchedPlugins);
          assert.isNull(held.evaluation);
          assert.isEmpty(
            yield* sql`SELECT 1 FROM factory_evidence_verdicts WHERE run_id = ${runId}`,
          );
          yield* sql`DROP TRIGGER pause_verifier`;
          yield* sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
            VALUES ('open','freeze','owner','owner','later','test')`;

          const verifyOutput = yield* webVerifier.verify({
            requestId,
            runId,
            stepId: stepVerify,
            attemptId: attemptVerify,
            projectId,
            intentRevision: initialRev,
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
            repoPath: TrimmedNonEmptyString.make("/workspace/b2-e2e"),
            viewers: [OWNER],
            criteria: [critVerify],
            preset: {
              ...PUBLIC_WEB_PRESET,
              targetUrl: TrimmedNonEmptyString.make(`http://127.0.0.1:${port}/`),
            },
            evaluator: WebVerifierPlugin.evaluateWebCriterionObservation,
          });

          assert.strictEqual(verifyOutput.observations.length, 1);
          assert.strictEqual(verifyOutput.observations[0]?.verdict, "pass");
          const verifiedArtifactIds = verifyOutput.observations[0]!.artifactIds;
          assert.isAbove(verifiedArtifactIds.length, 0);

          // Record one artifact + pass verdict for the unaffected step as well.
          const unaffectedBytes = new TextEncoder().encode("<html><body>B2 E2E App</body></html>");
          const unaffectedArtifact = yield* artifacts.record({
            requestId,
            runId,
            stepId: stepUnaffected,
            kind: "dom_snapshot",
            mimeType: "text/html",
            bytes: unaffectedBytes,
            binding: {
              buildId: BUILD_ID,
              headRevision: HEAD_REV,
              attemptId: attemptUnaffected,
              criterionId: critUnaffected.criterionId,
              toolCallId: TrimmedNonEmptyString.make("tool:unaffected:1"),
              contentSha256: sha256Bytes(unaffectedBytes),
              intentRevision: initialRev,
              viewers: [OWNER],
            },
          });
          yield* verdicts.submit({
            criterionId: critUnaffected.criterionId,
            requestId,
            runId,
            attemptId: attemptUnaffected,
            intentRevision: initialRev,
            pluginName: WEB_VERIFIER_PLUGIN_NAME,
            pluginVersion: "1.0.0",
            verdict: "pass",
            executed: true,
            expectedSummary: critUnaffected.expectationText,
            observedSummary: "Observed B2 E2E App",
            blockedCause: null,
            artifactIds: [unaffectedArtifact.artifactId],
          });

          const runReport = yield* rpc.getRunReport({ requestId, runId }, OWNER_SESSION);
          assert.isTrue(runReport.acceptance.accepted);
          assert.deepStrictEqual(runReport.accounting, {
            total: 2,
            executed: 2,
            passed: 2,
            failed: 0,
            blocked: 0,
            excepted: 0,
          });

          // Verify all 8 artifact binding fields on the recorded artifact.
          const firstArtifactId = verifiedArtifactIds[0]!;
          const fetchedArt = yield* rpc.getArtifact({ artifactId: firstArtifactId }, OWNER_SESSION);
          assert.strictEqual(fetchedArt.artifact.binding.buildId, BUILD_ID);
          assert.strictEqual(fetchedArt.artifact.binding.headRevision, HEAD_REV);
          assert.strictEqual(fetchedArt.artifact.binding.attemptId, attemptVerify);
          assert.strictEqual(fetchedArt.artifact.binding.criterionId, critVerify.criterionId);
          assert.isAbove(fetchedArt.artifact.binding.toolCallId.length, 0);
          assert.strictEqual(fetchedArt.artifact.binding.contentSha256.length, 64);
          assert.strictEqual(fetchedArt.artifact.binding.intentRevision, initialRev);
          assert.deepStrictEqual([...fetchedArt.artifact.binding.viewers], [OWNER]);

          // 4. ArtifactHttpHandler 200 vs 403 + SnapshotStore bounds & proof isolation
          const okResponse = yield* artifactHttp.handleHttpRequest(firstArtifactId, OWNER_SESSION);
          assert.strictEqual(okResponse.status, 200);
          const forbiddenResponse = yield* artifactHttp.handleHttpRequest(
            firstArtifactId,
            READ_ONLY_SESSION,
          );
          assert.strictEqual(forbiddenResponse.status, 403);

          // Media gateway mirrors HTTP auth rules.
          const mediaOk = yield* media.readEvidenceArtifact(firstArtifactId, OWNER_SESSION);
          assert.strictEqual(mediaOk._tag, "Ok");
          const mediaForbidden = yield* media.readEvidenceArtifact(
            firstArtifactId,
            READ_ONLY_SESSION,
          );
          assert.strictEqual(mediaForbidden._tag, "Forbidden");

          // Enforce SnapshotStore bounds (maxFrames: 2) and prove SnapshotId cannot pass as proof.
          yield* rpc.setSnapshotProjectConfig(
            {
              projectId,
              enabled: true,
              maxFrames: 2,
              maxBytes: 1024 * 1024,
            },
            OWNER_SESSION,
          );
          const frame1 = yield* snapshots.recordFrame({
            requestId,
            runId,
            projectId,
            trigger: "interaction",
            sourceIdentity: "window:web-preview-1",
            mimeType: "image/png",
            bytes: new Uint8Array([1, 2, 3, 4]),
          });
          if (frame1._tag !== "Recorded") {
            assert.fail(`Expected Recorded snapshot frame, got ${frame1._tag}`);
          }
          const snapId: SnapshotId = frame1.snapshot.snapshotId;

          const frame2 = yield* snapshots.recordFrame({
            requestId,
            runId,
            projectId,
            trigger: "sampler_30s",
            sourceIdentity: "window:web-preview-1",
            mimeType: "image/png",
            bytes: new Uint8Array([5, 6, 7, 8]),
          });
          assert.strictEqual(frame2._tag, "Recorded");

          const frame3 = yield* snapshots.recordFrame({
            requestId,
            runId,
            projectId,
            trigger: "sampler_30s",
            sourceIdentity: "window:web-preview-1",
            mimeType: "image/png",
            bytes: new Uint8Array([9, 10, 11, 12]),
          });
          assert.deepStrictEqual(frame3, { _tag: "Skipped", reason: "bounds_reached" });

          const snapMediaOk = yield* media.readAmbientSnapshot(snapId, READ_ONLY_SESSION);
          assert.strictEqual(snapMediaOk._tag, "Ok");

          // Ambient SnapshotId is rejected by ArtifactHttpHandler (404) and VerdictStore.
          const ambientOnEvidence = yield* artifactHttp.handleHttpRequest(
            ArtifactId.make(snapId),
            OWNER_SESSION,
          );
          assert.strictEqual(ambientOnEvidence.status, 404);

          const ambientProofErr = yield* Effect.flip(
            verdicts.submit({
              criterionId: critVerify.criterionId,
              requestId,
              runId,
              attemptId: attemptVerify,
              intentRevision: initialRev,
              pluginName: WEB_VERIFIER_PLUGIN_NAME,
              pluginVersion: "1.0.0",
              verdict: "pass",
              executed: true,
              expectedSummary: critVerify.expectationText,
              observedSummary: "Attempted ambient proof",
              blockedCause: null,
              artifactIds: [ArtifactId.make(snapId)],
            }),
          );
          assert.strictEqual(ambientProofErr.reason, "artifact_not_found_in_verification_store");

          // 5. Web preview publish, NativeChangeDetector, and EasPreviewSender readback reconcile
          const webPublish = yield* rpc.publishPreview(
            {
              requestId,
              runId,
              stepId: stepVerify,
              attemptId: attemptVerify,
              targetKind: "web_preview",
              testedHead: HEAD_REV,
              buildId: BUILD_ID,
              binaryProvenance: {
                environment: "web",
                runtimeVersion: null,
                nativeFingerprint: null,
                verifiedOnBinaryId: BUILD_ID,
              },
              fence,
            },
            OWNER_SESSION,
          );
          assert.strictEqual(webPublish.card.state, "ready");
          assert.strictEqual(webPublish.card.testedHead, HEAD_REV);
          assert.strictEqual(webPublish.card.buildId, BUILD_ID);
          assert.strictEqual(webPublish.card.artifactKind, "web_preview");
          assert.isTrue(webPublish.card.artifactIdentity.startsWith("web-"));
          assert.isNotNull(webPublish.card.previewUrl);

          const [webEffectRow] = yield* sql<{ readonly readback_key: string | null }>`
            SELECT readback_key FROM factory_steering_effects
            WHERE effect_key = ${webPublish.card.effectKey}
          `;
          assert.strictEqual(webEffectRow?.readback_key, webPublish.card.effectKey);

          // S1-06: Publishing with an unverified testedHead/buildId is rejected with not_accepted.
          const unverifiedHeadErr = yield* Effect.flip(
            rpc.publishPreview(
              {
                requestId,
                runId,
                stepId: stepVerify,
                attemptId: attemptVerify,
                targetKind: "web_preview",
                testedHead: TrimmedNonEmptyString.make("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
                buildId: BUILD_ID,
                binaryProvenance: {
                  environment: "web",
                  runtimeVersion: null,
                  nativeFingerprint: null,
                  verifiedOnBinaryId: BUILD_ID,
                },
                fence,
              },
              OWNER_SESSION,
            ),
          );
          assert.strictEqual(unverifiedHeadErr.reason, "not_accepted");

          // NativeChangeDetector refuses incompatible OTA with `needs_fresh_binary` BEFORE claim!
          const otaNeedsFresh = yield* previews.publish(
            {
              requestId,
              runId,
              stepId: stepVerify,
              attemptId: attemptVerify,
              targetKind: "eas_compatible_update",
              testedHead: HEAD_REV,
              buildId: BUILD_ID,
              binaryProvenance: {
                environment: "simulator",
                runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
                nativeFingerprint: CHANGED_NATIVE_FP,
                verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary:001"),
              },
              fence,
            },
            { baseNativeFingerprint: BASE_NATIVE_FP },
          );
          assert.strictEqual(otaNeedsFresh.state, "needs_fresh_binary");
          assert.strictEqual(easTransport.submissionCount(), 0);

          // EasPreviewSender timeout_after_accept -> submission_ambiguous + readback_key reconcile
          // with ZERO duplicate sends.
          easTransport.setFailureMode("timeout_after_accept");
          const easAmbiguous = yield* rpc.publishPreview(
            {
              requestId,
              runId,
              stepId: stepVerify,
              attemptId: attemptVerify,
              targetKind: "ios_device_build",
              testedHead: HEAD_REV,
              buildId: BUILD_ID,
              binaryProvenance: {
                environment: "simulator",
                runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
                nativeFingerprint: BASE_NATIVE_FP,
                verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary:001"),
              },
              fence,
            },
            OWNER_SESSION,
          );
          assert.strictEqual(easAmbiguous.card.state, "submission_ambiguous");
          const expectedReadbackKey = computeEasReadbackKey(easAmbiguous.card.effectKey);
          assert.strictEqual(easAmbiguous.card.remoteRef, expectedReadbackKey);
          assert.strictEqual(easTransport.submissionCount(expectedReadbackKey), 1);

          const [easEffectBefore] = yield* sql<{
            readonly readback_key: string | null;
            readonly readback_confirmed_at: string | null;
          }>`
            SELECT readback_key, readback_confirmed_at FROM factory_steering_effects
            WHERE effect_key = ${easAmbiguous.card.effectKey}
          `;
          assert.strictEqual(easEffectBefore?.readback_key, expectedReadbackKey);
          assert.isNull(easEffectBefore?.readback_confirmed_at);

          // Reconcile resolves via embedded readback_key without resending!
          easTransport.setFailureMode("none");
          const reconciled = yield* rpc.reconcilePreview(
            { cardId: easAmbiguous.card.cardId },
            OWNER_SESSION,
          );
          assert.isTrue(reconciled.reconciled);
          assert.strictEqual(reconciled.card.state, "ready");
          assert.strictEqual(easTransport.submissionCount(expectedReadbackKey), 1);
          assert.isNotNull(reconciled.card.previewUrl);

          const [easEffectAfter] = yield* sql<{
            readonly readback_confirmed_at: string | null;
          }>`
            SELECT readback_confirmed_at FROM factory_steering_effects
            WHERE effect_key = ${easAmbiguous.card.effectKey}
          `;
          assert.isNotNull(easEffectAfter?.readback_confirmed_at);

          // 6. Material steer via SteeringClassification + EvidenceInvalidation
          const steerCommandId = CommandId.make("cmd:material-steer-1");
          yield* receipts.receive({
            commandId: steerCommandId,
            requestId,
            author: OWNER,
            kind: "steer",
            target: { stepId: stepVerify, seenAttemptId: attemptVerify },
            expectedIntentRevision: initialRev,
            content: "Change checkout total layout to split tax and subtotal",
          });
          const classifyOutcome = yield* classification.classify(steerCommandId);
          assert.strictEqual(classifyOutcome.classification, "material");
          assert.strictEqual(classifyOutcome.intentRevision, 1);

          const affectedArtifactAfter = yield* artifacts.get(firstArtifactId, OWNER);
          if (Option.isNone(affectedArtifactAfter)) {
            assert.fail("Expected affected artifact to exist after material steer");
          }
          assert.isFalse(affectedArtifactAfter.value.valid);
          assert.strictEqual(affectedArtifactAfter.value.invalidatedByCommandId, steerCommandId);

          const unaffectedArtifactAfter = yield* artifacts.get(
            unaffectedArtifact.artifactId,
            OWNER,
          );
          if (Option.isNone(unaffectedArtifactAfter)) {
            assert.fail("Expected unaffected artifact to exist after material steer");
          }
          assert.isTrue(unaffectedArtifactAfter.value.valid);

          const reportAfterSteer = yield* verdicts.evaluateRun({
            requestId,
            runId,
            intentRevision: initialRev,
          });
          assert.isFalse(reportAfterSteer.acceptance.accepted);
          const affectedVerdict = reportAfterSteer.verdicts.find(
            (v) => v.criterionId === critVerify.criterionId,
          );
          const unaffectedVerdict = reportAfterSteer.verdicts.find(
            (v) => v.criterionId === critUnaffected.criterionId,
          );
          assert.isDefined(affectedVerdict);
          assert.isFalse(affectedVerdict!.valid);
          assert.isDefined(unaffectedVerdict);
          assert.isTrue(unaffectedVerdict!.valid);

          // 7. DecisionRpc.listForRequest returns reason-bearing decisions
          const decisionId = SteeringDecisionId.make("dec:b2-e2e-1");
          // A scope decision binds no build; approving a build-bound card needs a verified build.
          const decisionBinding = {
            intentRevision: FactoryIntentRevision.make(1),
            headRevision: null,
            build: null,
          };
          yield* decisions.open({
            decisionId,
            requestId,
            projectId: TrimmedNonEmptyString.make(projectId),
            stepId: stepVerify,
            sourceThreadId: ThreadId.make(requestId),
            title: TrimmedNonEmptyString.make("Approve revised checkout preview scope"),
            owner: OWNER,
            permittedActions: ["approve", "reject"],
            scopeStepIds: [stepVerify],
            binding: decisionBinding,
            supersedes: null,
          });

          const settledDecision = yield* rpc.decide(
            {
              commandId: CommandId.make("cmd:decide-b2-e2e-1"),
              decisionId,
              action: "approve",
              seenBinding: decisionBinding,
              rationale: TrimmedNonEmptyString.make(
                "Split tax line meets PM spec while keeping checkout totals auditable.",
              ),
              alternativesConsidered: [
                TrimmedNonEmptyString.make("Inline tax inside subtotal label (rejected)"),
                TrimmedNonEmptyString.make("Hide tax until final confirmation modal (rejected)"),
              ],
            },
            OWNER_SESSION,
          );
          assert.isFalse(settledDecision.duplicate);
          assert.strictEqual(settledDecision.decision.state, "closed");

          const listedDecisions = yield* decisionRpc.listDecisionsForRequest(
            { requestId },
            OWNER_SESSION,
          );
          assert.strictEqual(listedDecisions.decisions.length, 1);
          const record = listedDecisions.decisions[0]!;
          assert.strictEqual(record.decisionId, decisionId);
          assert.strictEqual(record.owner, OWNER);
          assert.strictEqual(
            record.rationale,
            "Split tax line meets PM spec while keeping checkout totals auditable.",
          );
          assert.deepStrictEqual(
            [...record.alternativesConsidered],
            [
              "Inline tax inside subtotal label (rejected)",
              "Hide tax until final confirmation modal (rejected)",
            ],
          );
          assert.isTrue(record.approvalValid);
        } finally {
          server.close();
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S1-04: default B2Runtime.layer blocks preview publish with unconfigured_transport (never fake ready) and exports shared invalidationHookLayer",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-b2-default-"));
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const platformLayer = Layer.mergeAll(
        sqliteLayer,
        NodeServices.layer,
        makeServerConfigLayer(stateDir),
      );
      const migrationsLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(sqliteLayer));
      const defaultB2Layer = B2Runtime.layer.pipe(Layer.provide(migrationsLayer));
      const testLayer = Layer.mergeAll(
        migrationsLayer,
        FactoryCoordinator.layer,
        SteeringIdentity.layer,
        defaultB2Layer,
        B2Runtime.invalidationHookLayer.pipe(Layer.provide(migrationsLayer)),
      ).pipe(Layer.provideMerge(platformLayer));

      return Effect.gen(function* () {
        const previews = yield* PreviewPublisherService.PreviewPublisherService;
        const hook = yield* SteeringClassification.EvidenceInvalidationHook;
        assert.isDefined(hook.onMaterialRevision);

        const card = yield* previews.publish(
          {
            requestId: FactoryRequestId.make("req:b2-no-transport"),
            runId: FactoryRunId.make("run:b2-no-transport"),
            stepId: FactoryStepId.make("step:no-transport"),
            attemptId: FactoryAttemptId.make("attempt:no-transport"),
            targetKind: "web_preview",
            testedHead: HEAD_REV,
            buildId: BUILD_ID,
            binaryProvenance: {
              environment: "web",
              runtimeVersion: null,
              nativeFingerprint: null,
              verifiedOnBinaryId: BUILD_ID,
            },
            fence: {
              leaseFence: FactoryCoordinator.FactoryCoordinator ? (1 as never) : (1 as never),
              emitterId: FactoryEmitterId.make("runner:default"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              turnEpoch: 1 as never,
            },
          },
          { enforceAcceptance: false },
        );
        assert.strictEqual(card.state, "blocked");
        assert.isNull(card.previewUrl);
        assert.include(card.edgeDetail ?? "", "unconfigured_transport");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(stateDir, { recursive: true, force: true });
          }),
        ),
        Effect.provide(testLayer),
      );
    },
  );
});

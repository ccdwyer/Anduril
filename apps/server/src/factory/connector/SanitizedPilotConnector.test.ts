import { assert, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type PilotConnectorRunRequest,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import { makeFakePreviewStore } from "../b2/fakes/FakeB2Ports.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { PreviewStorePort } from "../b2/ports/PreviewStorePort.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as VerifierLauncher from "../plugins/host/VerifierLauncher.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as SteeringTemplateUses from "../steering/templates/SteeringTemplateUses.ts";
import { PilotConnectorService } from "./PilotConnector.ts";
import {
  SANITIZED_PILOT_FIXTURE_CONFIG,
  sanitizedPilotConnectorLayer,
  type SanitizedPilotConnectorOptions,
} from "./SanitizedPilotConnector.ts";

const OWNER = SteeringAuthorId.make("environment-owner");

const makeRequest = (suffix: string): PilotConnectorRunRequest => ({
  connectorId: SANITIZED_PILOT_FIXTURE_CONFIG.connectorId,
  requestId: FactoryRequestId.make(`req:sanitized-${suffix}`),
  runId: FactoryRunId.make(`run:sanitized-${suffix}`),
  stepId: FactoryStepId.make("step:verify"),
  attemptId: FactoryAttemptId.make(`att:${suffix}`),
  intentRevision: FactoryIntentRevision.make(0),
  headRevision: TrimmedNonEmptyString.make("79fd5ed430aeca72bc5ce211581074f00fccdb71"),
  buildId: TrimmedNonEmptyString.make(`build-${suffix}`),
  pmRequestText: TrimmedNonEmptyString.make("Ensure sanitized reference app shows welcome hero."),
  viewers: [OWNER],
});

const makeLayer = (options?: SanitizedPilotConnectorOptions) =>
  sanitizedPilotConnectorLayer(options).pipe(
    Layer.provideMerge(VerifierLauncher.layer),
    Layer.provideMerge(PluginRegistry.layer),
    Layer.provideMerge(VerdictStore.layer),
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provideMerge(Layer.sync(PreviewStorePort, () => makeFakePreviewStore())),
    Layer.provideMerge(SteeringTemplateUses.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
    Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pilot-connector-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

it.effect(
  "runs end-to-end connector -> verifier -> artifact store -> verdict acceptance -> preview card",
  () =>
    Effect.gen(function* () {
      const connector = yield* PilotConnectorService;
      const artifacts = yield* ArtifactStorePort;
      const previews = yield* PreviewStorePort;
      const templateUses = yield* SteeringTemplateUses.SteeringTemplateUses;

      const req = makeRequest("ok");
      const result = yield* connector.run(SANITIZED_PILOT_FIXTURE_CONFIG, req);

      assert.strictEqual(result.status, "preview_ready");
      assert.isTrue(result.acceptance?.accepted);
      assert.deepStrictEqual(result.acceptance?.accounting, {
        total: 1,
        executed: 1,
        passed: 1,
        failed: 0,
        blocked: 0,
        excepted: 0,
      });
      assert.strictEqual(result.previewCards.length, 1);
      assert.strictEqual(result.previewCards[0]?.testedHead, req.headRevision);
      assert.strictEqual(result.previewCards[0]?.buildId, req.buildId);
      assert.strictEqual(result.previewCards[0]?.state, "ready");

      // Artifacts persisted in verification store & template recorded.
      const storedArtifacts = yield* artifacts.listByRequest(req.requestId, OWNER);
      assert.strictEqual(storedArtifacts.length, 1);
      const storedCards = yield* previews.listByRequest(req.requestId);
      assert.strictEqual(storedCards.length, 1);
      const usedTemplates = yield* templateUses.usedBy(req.runId);
      assert.strictEqual(usedTemplates[0]?.templateId, "verifier");
    }).pipe(Effect.provide(makeLayer({ simulateOutcome: "pass" }))),
);

it.effect(
  "blocks preview publication when fixture verification fails or executes zero checks",
  () =>
    Effect.gen(function* () {
      const connector = yield* PilotConnectorService;
      const previews = yield* PreviewStorePort;

      const req = makeRequest("zero");
      const result = yield* connector.run(SANITIZED_PILOT_FIXTURE_CONFIG, req);
      assert.strictEqual(result.status, "blocked");
      assert.isFalse(result.acceptance?.accepted);
      assert.strictEqual(result.acceptance?.accounting.blocked, 1);
      assert.strictEqual(result.previewCards.length, 0);
      assert.strictEqual((yield* previews.listByRequest(req.requestId)).length, 0);
    }).pipe(Effect.provide(makeLayer({ simulateOutcome: "zero_execution" }))),
);

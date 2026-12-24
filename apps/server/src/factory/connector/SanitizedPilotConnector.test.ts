import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type { PilotConnectorRunRequest } from "@t3tools/contracts/factoryConnector";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { makeFakePreviewStore } from "../verification/fakes/FakeVerificationPorts.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { PreviewStorePort } from "../preview/PreviewStorePort.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as VerifierLauncher from "../plugins/host/VerifierLauncher.ts";
import { runFactoryPreviewMigrations } from "../preview/PreviewMigrations.ts";
import * as PreviewStore from "../preview/PreviewStore.ts";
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

const makeLayer = (options?: SanitizedPilotConnectorOptions, store?: PreviewStorePort["Service"]) =>
  sanitizedPilotConnectorLayer(options).pipe(
    Layer.provideMerge(VerifierLauncher.layer),
    Layer.provideMerge(PluginRegistry.layer),
    Layer.provideMerge(VerdictStore.layer),
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provideMerge(store ? Layer.succeed(PreviewStorePort, store) : PreviewStore.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryPreviewMigrations())),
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
      const proof = yield* artifacts.readBytes(storedArtifacts[0]!.artifactId, OWNER);
      assert.strictEqual(proof.artifact.kind, "console_log");
      assert.strictEqual(proof.artifact.mimeType, "text/plain");
      const log = new TextDecoder().decode(proof.bytes);
      assert.include(log, "Simulated verifier pass");
      assert.include(log, req.headRevision);
      assert.include(log, req.buildId);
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

it.effect.each([
  { runId: FactoryRunId.make("previous-run") },
  { requestId: FactoryRequestId.make("another-request") },
  { intentRevision: FactoryIntentRevision.make(2) },
  { stepId: FactoryStepId.make("other-step") },
  { testedHead: "previous-head" },
  { buildId: "previous-build" },
  { artifactKind: "ios_simulator_build" },
  { blockedReason: "proof_unavailable" },
  { previewUrl: null },
  { previewUrl: "not a URL" },
  { previewUrl: "http://preview.example.test/" },
  { expiresAtMs: null },
  { expiresAtMs: 8_640_000_000_000_001 },
  {
    binaryProvenance: {
      environment: "web",
      verifiedOnBinaryId: "previous-build",
      nativeFingerprint: null,
      runtimeVersion: null,
    },
  },
  {
    binaryProvenance: {
      environment: "simulator",
      verifiedOnBinaryId: "build-stale",
      nativeFingerprint: null,
      runtimeVersion: null,
    },
  },
  { expiresAtMs: 0 },
] as const)("rejects a ready preview with a stale or unusable receipt %j", (override) =>
  Effect.gen(function* () {
    const connector = yield* PilotConnectorService;
    const error = yield* Effect.flip(
      connector.run(SANITIZED_PILOT_FIXTURE_CONFIG, makeRequest("stale")),
    );
    assert.strictEqual(error.stage, "publishPreview");
  }).pipe(
    Effect.provide(
      makeLayer(
        {},
        {
          ...makeFakePreviewStore(),
          upsertCard: (card) => Effect.succeed({ ...card, ...override }),
        },
      ),
    ),
  ),
);

it.effect.each(["web", "simulator"] as const)(
  "rejects a simulator receipt with only web checks (%s)",
  (environment) =>
    Effect.gen(function* () {
      const connector = yield* PilotConnectorService;
      const error = yield* Effect.flip(
        connector.run(
          {
            ...SANITIZED_PILOT_FIXTURE_CONFIG,
            previewTargetKinds: ["web_preview", "ios_simulator_build"],
          },
          makeRequest("simulator"),
        ),
      );
      assert.strictEqual(error.stage, "publishPreview");
    }).pipe(
      Effect.provide(
        makeLayer(
          {},
          {
            ...makeFakePreviewStore(),
            upsertCard: (card) =>
              Effect.succeed({
                ...card,
                artifactKind: "ios_simulator_build",
                binaryProvenance: { ...card.binaryProvenance, environment },
              }),
          },
        ),
      ),
    ),
);

it.effect("keeps separate previews for verified rebuilds of the same commit", () =>
  Effect.gen(function* () {
    const connector = yield* PilotConnectorService;
    const first = makeRequest("first");
    const rebuild = { ...makeRequest("rebuild"), requestId: first.requestId };
    for (const request of [first, rebuild, rebuild]) {
      const result = yield* connector.run(SANITIZED_PILOT_FIXTURE_CONFIG, request);
      assert.strictEqual(result.status, "preview_ready");
    }
    const previews = yield* PreviewStorePort;
    const cards = yield* previews.listByRequest(first.requestId);
    assert.sameMembers(
      cards.map((card) => card.buildId),
      [first.buildId, rebuild.buildId],
    );
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each(["head_revision", "build_id", "attempt_id"] as const)(
  "withholds a preview when matching evidence and verdict refer to a previous %s",
  (field) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const connector = yield* PilotConnectorService;
      const previews = yield* PreviewStorePort;
      const request = makeRequest("prior-proof");
      yield* sql`CREATE TEMP TRIGGER stale_proof AFTER INSERT ON factory_evidence_verdicts
        BEGIN
          UPDATE factory_evidence_artifacts SET ${sql(field)}='prior' WHERE run_id=NEW.run_id;
          UPDATE factory_evidence_verdicts SET ${sql(field)}='prior' WHERE verdict_id=NEW.verdict_id;
        END`;
      const outcome = yield* connector
        .run(SANITIZED_PILOT_FIXTURE_CONFIG, request)
        .pipe(
          Effect.match({ onSuccess: (result) => result.status, onFailure: (error) => error.stage }),
        );
      assert.strictEqual(outcome, field === "attempt_id" ? "runVerification" : "blocked");
      assert.isEmpty(yield* previews.listByRequest(request.requestId));
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("does not substitute the fixture verifier for a different configured verifier", () =>
  Effect.gen(function* () {
    const connector = yield* PilotConnectorService;
    const request = makeRequest("other-verifier");
    const error = yield* Effect.flip(
      connector.run(
        { ...SANITIZED_PILOT_FIXTURE_CONFIG, verifierPlugins: ["factory.verifier.ios"] },
        request,
      ),
    );
    assert.strictEqual(error.stage, "config");
    const previews = yield* PreviewStorePort;
    assert.isEmpty(yield* previews.listByRequest(request.requestId));
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("publishes a repeated web target once and returns a single receipt", () => {
  const store = makeFakePreviewStore();
  let writes = 0;
  return Effect.gen(function* () {
    const connector = yield* PilotConnectorService;
    const result = yield* connector.run(
      { ...SANITIZED_PILOT_FIXTURE_CONFIG, previewTargetKinds: ["web_preview", "web_preview"] },
      makeRequest("repeated"),
    );
    assert.strictEqual(result.status, "preview_ready");
    assert.strictEqual(writes, 1);
    assert.lengthOf(result.previewCards, 1);
  }).pipe(
    Effect.provide(
      makeLayer(
        {},
        {
          ...store,
          upsertCard: (card) => {
            writes++;
            return store.upsertCard(card);
          },
        },
      ),
    ),
  );
});

it.effect("keeps verification separate from readiness when one requested target is missing", () =>
  Effect.gen(function* () {
    const connector = yield* PilotConnectorService;
    const request = makeRequest("partial");
    const result = yield* connector.run(
      {
        ...SANITIZED_PILOT_FIXTURE_CONFIG,
        previewTargetKinds: ["web_preview", "ios_simulator_build"],
      },
      request,
    );
    assert.strictEqual(result.status, "verified");
    const previews = yield* PreviewStorePort;
    const cards = yield* previews.listByRequest(request.requestId);
    assert.deepStrictEqual(
      cards.map((card) => card.artifactKind),
      ["web_preview"],
    );
  }).pipe(Effect.provide(makeLayer())),
);

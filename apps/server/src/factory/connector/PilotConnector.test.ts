import { assert, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type PilotConnectorConfig,
  type PilotConnectorRunRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  layerFromConnector,
  PilotConnectorService,
  runPilotConnectorPipeline,
  validatePilotConnectorConfig,
  type PilotConnector,
} from "./PilotConnector.ts";

const validConfig: PilotConnectorConfig = {
  connectorId: TrimmedNonEmptyString.make("connector:test"),
  projectId: ProjectId.make("proj:test"),
  displayName: TrimmedNonEmptyString.make("Test Pilot"),
  repoPathOrUrl: TrimmedNonEmptyString.make("https://github.com/example/reference-app"),
  defaultBranch: TrimmedNonEmptyString.make("main"),
  verifierPlugins: [TrimmedNonEmptyString.make("factory.verifier.web")],
  previewTargetKinds: ["web_preview"],
  secretNames: [TrimmedNonEmptyString.make("PILOT_DEPLOY_TOKEN")],
};

const sampleRequest: PilotConnectorRunRequest = {
  connectorId: TrimmedNonEmptyString.make("connector:test"),
  requestId: FactoryRequestId.make("req:pilot-1"),
  runId: FactoryRunId.make("run:pilot-1"),
  stepId: FactoryStepId.make("step:1"),
  attemptId: FactoryAttemptId.make("att:1"),
  intentRevision: FactoryIntentRevision.make(0),
  headRevision: TrimmedNonEmptyString.make("abcdef123456"),
  buildId: TrimmedNonEmptyString.make("build-1"),
  pmRequestText: TrimmedNonEmptyString.make("Verify landing page header"),
  viewers: [SteeringAuthorId.make("environment-owner")],
};

it.effect(
  "validates sanitized PilotConnectorConfig and rejects raw secrets, URL creds, and hardcoded host paths",
  () =>
    Effect.gen(function* () {
      const ok = yield* validatePilotConnectorConfig(validConfig);
      assert.strictEqual(ok.connectorId, validConfig.connectorId);

      const rawSecret = yield* Effect.flip(
        validatePilotConnectorConfig({
          ...validConfig,
          secretNames: ["ghp_secretToken1234567890"],
        }),
      );
      assert.strictEqual(rawSecret.stage, "config");

      const urlCreds = yield* Effect.flip(
        validatePilotConnectorConfig({
          ...validConfig,
          repoPathOrUrl: "https://user:supersecret@github.com/example/repo",
        }),
      );
      assert.strictEqual(urlCreds.stage, "config");

      const hardcodedPath = yield* Effect.flip(
        validatePilotConnectorConfig({
          ...validConfig,
          repoPathOrUrl: "/Users/factory-agent/workspace/app",
        }),
      );
      assert.strictEqual(hardcodedPath.stage, "config");
    }),
);

it.effect("skips publishPreview whenever verification acceptance is false", () =>
  Effect.gen(function* () {
    let publishCalled = false;
    const connector: PilotConnector = {
      ingestRequest: (_config, request) =>
        Effect.succeed({ request, criteria: [], diagnostics: ["ingested"] }),
      prepareWorkspace: (_config, ingested) =>
        Effect.succeed({
          repoPath: "fixture://repo",
          headRevision: ingested.request.headRevision,
          buildId: ingested.request.buildId,
          diagnostics: ["workspace"],
        }),
      runVerification: (_config, ingested) =>
        Effect.succeed({
          acceptance: {
            requestId: ingested.request.requestId,
            runId: ingested.request.runId,
            intentRevision: ingested.request.intentRevision,
            accepted: false,
            accounting: { total: 1, executed: 1, passed: 0, failed: 1, blocked: 0, excepted: 0 },
            blockingReasons: ["Criterion failed"],
          },
          diagnostics: ["failed"],
        }),
      publishPreview: () =>
        Effect.sync(() => {
          publishCalled = true;
          return { previewCards: [], diagnostics: [] };
        }),
    };

    const result = yield* runPilotConnectorPipeline(connector, validConfig, sampleRequest);
    assert.strictEqual(result.status, "blocked");
    assert.isFalse(publishCalled);
    assert.strictEqual(result.previewCards.length, 0);

    const viaService = yield* Effect.flatMap(PilotConnectorService, (svc) =>
      svc.run(validConfig, sampleRequest),
    ).pipe(Effect.provide(layerFromConnector(connector)));
    assert.strictEqual(viaService.status, "blocked");
  }),
);

import { assert, it } from "@effect/vitest";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  PilotConnectorConfig,
  PilotConnectorRunRequest,
} from "@t3tools/contracts/factoryConnector";
import { CriterionId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";

import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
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

it.effect.each([
  ["connector", "config"],
  ["request", "ingestRequest"],
  ["criterion", "ingestRequest"],
  ["step", "ingestRequest"],
  ["digest", "ingestRequest"],
  ["duplicate", "ingestRequest"],
  ["head", "prepareWorkspace"],
  ["build", "prepareWorkspace"],
  ["run", "runVerification"],
  ["revision", "runVerification"],
  ["platform", "runVerification"],
  ["unexecuted", "runVerification"],
  ["incomplete", "runVerification"],
  ["blocked", "runVerification"],
] as const)("refuses a mismatched %s before publication", ([change, stage]) =>
  Effect.gen(function* () {
    let published = false;
    const next = FactoryIntentRevision.make(1);
    const count = change === "duplicate" ? 2 : 1;
    const connector: PilotConnector = {
      ingestRequest: (_, request) =>
        Effect.succeed({
          request:
            change === "request"
              ? { ...request, viewers: [SteeringAuthorId.make("other")] }
              : request,
          criteria: Array.from(
            { length: count },
            () =>
              ({
                criterionId: CriterionId.make("header"),
                requestId: request.requestId,
                intentRevision: change === "criterion" ? next : request.intentRevision,
                title: request.pmRequestText,
                expectationText: request.pmRequestText,
                textSha256: sha256Hex(change === "digest" ? "other" : request.pmRequestText),
                platform: change === "platform" ? "ios" : "web",
                scopeStepIds: [change === "step" ? FactoryStepId.make("other") : request.stepId],
                createdAtMs: NonNegativeInt.make(0),
              }) as const,
          ),
          diagnostics: [],
        }),
      prepareWorkspace: () =>
        Effect.succeed({
          repoPath: "fixture://repo",
          headRevision: change === "head" ? "different" : sampleRequest.headRevision,
          buildId: change === "build" ? "different" : sampleRequest.buildId,
          diagnostics: [],
        }),
      runVerification: () =>
        Effect.succeed({
          acceptance: {
            requestId: sampleRequest.requestId,
            runId: change === "run" ? FactoryRunId.make("other") : sampleRequest.runId,
            intentRevision: change === "revision" ? next : sampleRequest.intentRevision,
            accepted: true,
            accounting: {
              total: change === "incomplete" ? 2 : count,
              executed: change === "unexecuted" ? 0 : count,
              passed: count,
              failed: 0,
              blocked: 0,
              excepted: 0,
            },
            blockingReasons: change === "blocked" ? ["No proof"] : [],
          },
          diagnostics: [],
        }),
      publishPreview: () =>
        Effect.sync(() => {
          published = true;
          return { previewCards: [], diagnostics: [] };
        }),
    };
    const config =
      change === "connector"
        ? { ...validConfig, connectorId: TrimmedNonEmptyString.make("another") }
        : validConfig;
    const error = yield* Effect.flip(runPilotConnectorPipeline(connector, config, sampleRequest));
    assert.strictEqual(error.stage, stage);
    assert.isFalse(published);
  }),
);

// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type CriterionSpec,
  type PluginManifest,
  type VerifierRunInput,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../config.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { VerdictPort } from "../../b2/ports/VerdictPort.ts";
import * as ArtifactStore from "../../evidence/artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import * as VerdictStore from "../../evidence/verdicts/VerdictStore.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import * as SteeringTemplateUses from "../../steering/templates/SteeringTemplateUses.ts";
import { runFactoryPluginMigrations } from "./PluginMigrations.ts";
import * as PluginRegistry from "./PluginRegistry.ts";
import * as VerifierLauncher from "./VerifierLauncher.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:launcher");
const STEP_A = FactoryStepId.make("step:a");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const PROJECT_ID = ProjectId.make("proj:launcher");
const OWNER = SteeringAuthorId.make("environment-owner");
const REV_0 = FactoryIntentRevision.make(0);

const webManifest: PluginManifest = {
  name: TrimmedNonEmptyString.make("factory.verifier.web"),
  version: TrimmedNonEmptyString.make("1.0.0"),
  kind: "verifier",
  capabilities: [TrimmedNonEmptyString.make("browser.chromium")],
  secretNames: [],
  configSchema: {},
};

const criterion: CriterionSpec = {
  criterionId: CriterionId.make("crit:home"),
  requestId: REQUEST_ID,
  intentRevision: REV_0,
  platform: "web",
  title: TrimmedNonEmptyString.make("Home renders"),
  expectationText: TrimmedNonEmptyString.make("Home page renders greeting"),
  textSha256: sha256(new TextEncoder().encode("Home page renders greeting")),
  scopeStepIds: [STEP_A],
  createdAtMs: 1_700_000_000_000,
};

const makeRunInput = (runId: FactoryRunId): VerifierRunInput => ({
  requestId: REQUEST_ID,
  runId,
  stepId: STEP_A,
  attemptId: ATTEMPT_1,
  projectId: PROJECT_ID,
  intentRevision: REV_0,
  headRevision: TrimmedNonEmptyString.make("abcdef123456"),
  buildId: TrimmedNonEmptyString.make("build-1"),
  repoPath: TrimmedNonEmptyString.make("/tmp/sanitized-fixture"),
  viewers: [OWNER],
  criteria: [criterion],
  preset: {
    schemaVersion: 1,
    presetId: TrimmedNonEmptyString.make("react-web-vite"),
    platform: "web",
    buildCommand: TrimmedNonEmptyString.make("npm run build"),
    previewCommand: TrimmedNonEmptyString.make("npx vite preview"),
    targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
    accountProvider: { mode: "none" },
    login: { mode: "none" },
  },
});

const testLayer = VerifierLauncher.layer.pipe(
  Layer.provideMerge(PluginRegistry.layer),
  Layer.provideMerge(VerdictStore.layer),
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(SteeringTemplateUses.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verifier-launcher-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "strips publication credentials, records verifier@1 template use, wires artifact & verdict stores, and blocks when disabled",
  () =>
    Effect.gen(function* () {
      const plugins = yield* PluginHostPort;
      const verdicts = yield* VerdictPort;
      const templateUses = yield* SteeringTemplateUses.SteeringTemplateUses;
      const launcher = yield* VerifierLauncher.VerifierLauncher;

      yield* plugins.registerPlugin(webManifest);
      yield* plugins.bindProject({
        projectId: PROJECT_ID,
        pluginName: webManifest.name,
        enabled: true,
        config: {},
      });
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [criterion],
      });

      const run1 = FactoryRunId.make("run:enabled");
      let capturedEnv: Readonly<Record<string, string>> = {};
      const launched = yield* launcher.launch({
        runInput: makeRunInput(run1),
        baseEnv: {
          PATH: "/usr/bin",
          NODE_ENV: "test",
          EXPO_TOKEN: "secret-expo",
          GH_TOKEN: "secret-gh",
          GITHUB_TOKEN: "secret-github",
          NPM_TOKEN: "secret-npm",
          ASANA_TOKEN: "secret-asana",
          CUSTOM_PUBLISH_API_KEY: "secret-publish",
        },
        runner: {
          manifest: webManifest,
          run: (input, ctx) =>
            Effect.gen(function* () {
              capturedEnv = ctx.env;
              const bytes = new TextEncoder().encode("home-screenshot");
              const art = yield* ctx.artifacts.record({
                requestId: input.requestId,
                runId: input.runId,
                stepId: input.stepId,
                kind: "screenshot",
                mimeType: "image/png",
                binding: {
                  buildId: input.buildId,
                  headRevision: input.headRevision,
                  attemptId: input.attemptId,
                  criterionId: criterion.criterionId,
                  toolCallId: TrimmedNonEmptyString.make("tool:browser-shot"),
                  contentSha256: sha256(bytes),
                  intentRevision: input.intentRevision,
                  viewers: input.viewers,
                },
                bytes,
              });
              return {
                pluginName: webManifest.name,
                pluginVersion: webManifest.version,
                platform: "web",
                headRevision: input.headRevision,
                buildId: input.buildId,
                templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
                observations: [
                  {
                    criterionId: criterion.criterionId,
                    expected: criterion.expectationText,
                    observed: "Greeting rendered on home page",
                    verdict: "pass",
                    executed: true,
                    blockedCause: null,
                    artifactIds: [art.artifactId],
                  },
                ],
                recordedAtMs: 1_700_000_001_000,
              };
            }),
        },
      });

      assert.isFalse(launched.disabled);
      assert.strictEqual(launched.templateRef, "verifier@1");

      // Publication credentials were stripped from isolated verifier env.
      assert.isTrue(VerifierLauncher.isPublicationCredentialEnvKey("EXPO_TOKEN"));
      assert.isFalse(VerifierLauncher.isPublicationCredentialEnvKey("NODE_ENV"));
      assert.deepStrictEqual(
        VerifierLauncher.stripPublicationCredentials({ PATH: "/bin", EXPO_TOKEN: "secret" }),
        { PATH: "/bin" },
      );
      assert.strictEqual(capturedEnv["PATH"], "/usr/bin");
      assert.strictEqual(capturedEnv["NODE_ENV"], "test");
      assert.isUndefined(capturedEnv["EXPO_TOKEN"]);
      assert.isUndefined(capturedEnv["GH_TOKEN"]);
      assert.isUndefined(capturedEnv["GITHUB_TOKEN"]);
      assert.isUndefined(capturedEnv["NPM_TOKEN"]);
      assert.isUndefined(capturedEnv["ASANA_TOKEN"]);
      assert.isUndefined(capturedEnv["CUSTOM_PUBLISH_API_KEY"]);

      // verifier@1 template use recorded in SteeringTemplateUses.
      const used = yield* templateUses.usedBy(run1);
      assert.strictEqual(used.length, 1);
      assert.strictEqual(used[0]?.templateId, "verifier");
      assert.strictEqual(used[0]?.version, 1);

      // Run is accepted through VerdictPort!
      const report1 = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run1,
        intentRevision: REV_0,
      });
      assert.isTrue(report1.acceptance.accepted);

      // Disable plugin -> launcher skips runner and submits blocked (plugin_disabled).
      yield* plugins.setEnabled(PROJECT_ID, webManifest.name, false);
      const run2 = FactoryRunId.make("run:disabled");
      let runnerCalledWhenDisabled = false;
      const disabledLaunch = yield* launcher.launch({
        runInput: makeRunInput(run2),
        runner: {
          manifest: webManifest,
          run: () =>
            Effect.sync(() => {
              runnerCalledWhenDisabled = true;
              throw new Error("Should not execute when disabled");
            }),
        },
      });
      assert.isTrue(disabledLaunch.disabled);
      assert.isFalse(runnerCalledWhenDisabled);
      assert.strictEqual(disabledLaunch.submittedVerdicts[0]?.verdict, "blocked");
      assert.strictEqual(disabledLaunch.submittedVerdicts[0]?.blockedCause, "plugin_disabled");

      const report2 = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run2,
        intentRevision: REV_0,
      });
      assert.isFalse(report2.acceptance.accepted);
      assert.strictEqual(report2.accounting.blocked, 1);

      // S1-11: Allowlist strips non-allowlisted secrets (AWS_ACCESS_KEY_ID, SSH_AUTH_SOCK, NODE_AUTH_TOKEN, etc.)
      // and scoped facade blocks cross-request writes and privileged operations (freezeCriteria/invalidate/delete).
      yield* plugins.setEnabled(PROJECT_ID, webManifest.name, true);
      const envAllow = VerifierLauncher.stripPublicationCredentials({
        PATH: "/usr/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp",
        NODE_ENV: "test",
        NODE_AUTH_TOKEN: "secret",
        CLOUDFLARE_API_TOKEN: "secret",
        AWS_ACCESS_KEY_ID: "AKIA1234",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
      });
      assert.deepStrictEqual(envAllow, {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp",
        NODE_ENV: "test",
      });

      const run3 = FactoryRunId.make("run:isolation");
      let crossRequestArtDenied = false;
      let freezeDenied = false;
      let invalidateDenied = false;
      yield* launcher.launch({
        runInput: makeRunInput(run3),
        runner: {
          manifest: webManifest,
          run: (input, ctx) =>
            Effect.gen(function* () {
              const bytes = new TextEncoder().encode("cross-req");
              const crossRes = yield* Effect.result(
                ctx.artifacts.record({
                  requestId: FactoryRequestId.make("req:other"),
                  runId: input.runId,
                  stepId: input.stepId,
                  kind: "screenshot",
                  mimeType: "image/png",
                  binding: {
                    buildId: input.buildId,
                    headRevision: input.headRevision,
                    attemptId: input.attemptId,
                    criterionId: criterion.criterionId,
                    toolCallId: TrimmedNonEmptyString.make("tool:cross"),
                    contentSha256: sha256(bytes),
                    intentRevision: input.intentRevision,
                    viewers: input.viewers,
                  },
                  bytes,
                }),
              );
              crossRequestArtDenied =
                crossRes._tag === "Failure" && crossRes.failure.reason === "not_permitted";

              const freezeRes = yield* Effect.result(
                ctx.verdicts.freezeCriteria({
                  requestId: input.requestId,
                  intentRevision: input.intentRevision,
                  criteria: [],
                }),
              );
              freezeDenied =
                freezeRes._tag === "Failure" && freezeRes.failure.reason === "owner_required";

              const invRes = yield* Effect.result(
                ctx.verdicts.invalidateForSteps({
                  requestId: input.requestId,
                  stepIds: [STEP_A],
                  commandId: TrimmedNonEmptyString.make("cmd:rogue") as never,
                }),
              );
              invalidateDenied =
                invRes._tag === "Failure" && invRes.failure.reason === "owner_required";

              return {
                pluginName: webManifest.name,
                pluginVersion: webManifest.version,
                platform: "web",
                headRevision: input.headRevision,
                buildId: input.buildId,
                templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
                observations: [],
                recordedAtMs: 1_700_000_002_000,
              };
            }),
        },
      });
      assert.isTrue(crossRequestArtDenied);
      assert.isTrue(freezeDenied);
      assert.isTrue(invalidateDenied);

      // S1-06: On runner_failed after a previous pass, launcher writes blocked verdicts so run is no longer accepted!
      const failedRelaunch = yield* Effect.flip(
        launcher.launch({
          runInput: {
            ...makeRunInput(run1),
            attemptId: FactoryAttemptId.make("att:2-fail"),
          },
          runner: {
            manifest: webManifest,
            run: () =>
              Effect.fail(
                new VerifierLauncher.VerifierLauncherError({
                  reason: "runner_failed",
                  message: "Simulated runner crash",
                }),
              ),
          },
        }),
      );
      assert.strictEqual(failedRelaunch.reason, "runner_failed");
      const reportAfterCrash = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run1,
        intentRevision: REV_0,
      });
      assert.isFalse(reportAfterCrash.acceptance.accepted);
      assert.strictEqual(reportAfterCrash.accounting.blocked, 1);
    }).pipe(Effect.provide(testLayer)),
);

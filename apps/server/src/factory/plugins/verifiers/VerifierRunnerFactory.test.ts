// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto/fs/os/path for deterministic test workspaces and SHA-256 hashes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
  type VerifierRunInput,
  type WebVerifierPresetConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeB2Layer, makeFakeVerdictPort } from "../../b2/fakes/FakeB2Ports.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { VerdictPort } from "../../b2/ports/VerdictPort.ts";
import { SteeringTemplateUses } from "../../steering/templates/SteeringTemplateUses.ts";
import * as VerifierLauncher from "../host/VerifierLauncher.ts";
import { makeFakeAndroidEmulatorDriver } from "./android/AndroidEmulatorDriver.ts";
import { ANDROID_VERIFIER_MANIFEST, ANDROID_VERIFIER_PLUGIN_NAME } from "./android/manifest.ts";
import { makeFakeIosAccountProvider } from "./ios/IosAccountProvider.ts";
import { makeFakeIosSimulatorDriver } from "./ios/IosSimulatorDriver.ts";
import { IOS_VERIFIER_MANIFEST, IOS_VERIFIER_PLUGIN_NAME } from "./ios/manifest.ts";
import {
  makeProductionVerifierRunners,
  validateVerifierCandidateInput,
  type ProductionVerifierRunOutput,
} from "./VerifierRunnerFactory.ts";
import { WEB_VERIFIER_MANIFEST, WEB_VERIFIER_PLUGIN_NAME } from "./web/manifest.ts";
import { makeFakeWebAccountProvider } from "./web/WebAccountProvider.ts";
import { makeFakeWebBrowserDriver, MINIMAL_PNG_BYTES } from "./web/WebBrowserDriver.ts";
import { computeBuildDirectoryDigest } from "./web/WebVerifierPlugin.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const PROJECT_ID = ProjectId.make("proj:runner-factory");
const REQUEST_ID = FactoryRequestId.make("req:rf-1");
const RUN_ID = FactoryRunId.make("run:rf-1");
const STEP_ID = FactoryStepId.make("step:verify");
const ATTEMPT_ID = FactoryAttemptId.make("attempt:rf-1");
const INTENT_REV = FactoryIntentRevision.make(1);
const OWNER = SteeringAuthorId.make("environment-owner");
const VALID_HEAD = TrimmedNonEmptyString.make("abcdef1234567890abcdef1234567890abcdef12");
const VALID_BUILD = TrimmedNonEmptyString.make("web-build:11223344556677889900aabb");

const VALID_WEB_PRESET: WebVerifierPresetConfig = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("react-web-vite"),
  platform: "web",
  buildCommand: TrimmedNonEmptyString.make("pnpm build"),
  previewCommand: TrimmedNonEmptyString.make("pnpm preview"),
  targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
  accountProvider: { mode: "none" },
  login: { mode: "none" },
};

const makeWebCriterion = (id: string, expectationText: string): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: INTENT_REV,
  platform: "web",
  title: TrimmedNonEmptyString.make("Web check"),
  expectationText: TrimmedNonEmptyString.make(expectationText),
  textSha256: sha256(expectationText),
  scopeStepIds: [STEP_ID],
  createdAtMs: 1_700_000_000_000,
});

const makeValidWebInput = (overrides?: Partial<VerifierRunInput>): VerifierRunInput => ({
  requestId: REQUEST_ID,
  runId: RUN_ID,
  stepId: STEP_ID,
  attemptId: ATTEMPT_ID,
  projectId: PROJECT_ID,
  intentRevision: INTENT_REV,
  headRevision: VALID_HEAD,
  buildId: VALID_BUILD,
  repoPath: TrimmedNonEmptyString.make("/workspace/candidate-app"),
  viewers: [OWNER],
  criteria: [makeWebCriterion("crit:web:1", "Page displays 'Archive'")],
  preset: VALID_WEB_PRESET,
  ...overrides,
});

it("rejects placeholder HEAD, placeholder buildId, process.cwd(), buildCommand='true', and empty/generic criteria", () => {
  const valid = validateVerifierCandidateInput(makeValidWebInput(), "web");
  assert.isTrue(valid.ok);
  assert.isNull(valid.reason);

  const headPlaceholder = validateVerifierCandidateInput(
    makeValidWebInput({ headRevision: TrimmedNonEmptyString.make("HEAD") }),
    "web",
  );
  assert.isFalse(headPlaceholder.ok);
  assert.strictEqual(headPlaceholder.reason, "missing_candidate_manifest");

  const attemptBuildPlaceholder = validateVerifierCandidateInput(
    makeValidWebInput({ buildId: TrimmedNonEmptyString.make(`build:${ATTEMPT_ID}`) }),
    "web",
  );
  assert.isFalse(attemptBuildPlaceholder.ok);
  assert.strictEqual(attemptBuildPlaceholder.reason, "missing_candidate_manifest");

  const cwdFallback = validateVerifierCandidateInput(
    makeValidWebInput({ repoPath: TrimmedNonEmptyString.make(process.cwd()) }),
    "web",
  );
  assert.isFalse(cwdFallback.ok);
  assert.strictEqual(cwdFallback.reason, "missing_candidate_manifest");

  const trueBuildPreset = validateVerifierCandidateInput(
    makeValidWebInput({
      preset: {
        ...VALID_WEB_PRESET,
        buildCommand: TrimmedNonEmptyString.make("true"),
      },
    }),
    "web",
  );
  assert.isFalse(trueBuildPreset.ok);
  assert.strictEqual(trueBuildPreset.reason, "missing_candidate_manifest");

  const emptyCriteria = validateVerifierCandidateInput(makeValidWebInput({ criteria: [] }), "web");
  assert.isFalse(emptyCriteria.ok);
  assert.strictEqual(emptyCriteria.reason, "missing_frozen_criteria");

  const genericCriteria = validateVerifierCandidateInput(
    makeValidWebInput({
      criteria: [
        makeWebCriterion(
          "crit:generic",
          `Verify web acceptance criteria for request ${REQUEST_ID} at intent revision 1.`,
        ),
      ],
    }),
    "web",
  );
  assert.isFalse(genericCriteria.ok);
  assert.strictEqual(genericCriteria.reason, "missing_frozen_criteria");
});

it.effect(
  "supports per-platform enable/disable flags (omit or blocked_runner) for T2 Honest Failure",
  () =>
    Effect.gen(function* () {
      const onlyWeb = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
      });
      assert.strictEqual(onlyWeb.verifierRunners.length, 1);
      assert.isDefined(onlyWeb.byPluginName[WEB_VERIFIER_PLUGIN_NAME]);
      assert.isUndefined(onlyWeb.byPluginName[IOS_VERIFIER_PLUGIN_NAME]);
      assert.isUndefined(onlyWeb.byPluginName[ANDROID_VERIFIER_PLUGIN_NAME]);

      const blockedIos = makeProductionVerifierRunners({
        enableWeb: false,
        enableIos: false,
        enableAndroid: false,
        disabledBehavior: "blocked_runner",
      });
      assert.strictEqual(blockedIos.verifierRunners.length, 3);
      const fakeB2 = makeFakeB2Layer();
      const fakeVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
      const webRunner = blockedIos.get(WEB_VERIFIER_PLUGIN_NAME)!;
      const out = (yield* webRunner.run(makeValidWebInput(), {
        env: {},
        templateRef: "verifier@1",
        artifacts: fakeB2.handles.artifacts.service,
        verdicts: fakeVerdicts,
        secretBindings: {},
      })) as ProductionVerifierRunOutput;

      assert.strictEqual(out.blockedReason, "driver_unavailable");
      assert.strictEqual(out.observations[0]?.verdict, "blocked");
      assert.strictEqual(out.observations[0]?.executed, false);
      assert.strictEqual(out.observations[0]?.blockedCause, "driver_unavailable");
    }),
);

it.effect(
  "launches concrete web runner through VerifierLauncher with real artifacts and ZERO duplicate verdict writes",
  () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-web-candidate-"));
    const distDir = NodePath.join(tmpRoot, "dist");
    NodeFS.mkdirSync(distDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(distDir, "index.html"),
      "<html><head><title>App</title></head><body><h1>Archive</h1></body></html>",
    );

    const fakeB2 = makeFakeB2Layer();
    const baseVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
    let verdictSubmitCount = 0;
    const countingVerdicts = VerdictPort.of({
      ...baseVerdicts,
      submit: (subInput) => {
        verdictSubmitCount += 1;
        return baseVerdicts.submit(subInput);
      },
    });

    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: (inspectInput) => ({
        url: inspectInput.url,
        httpStatus: 200,
        title: "App",
        domHtml: "<html><body><h1>Archive</h1></body></html>",
        visibleText: "Archive",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 1,
      }),
    });

    const baseLayer = Layer.mergeAll(
      fakeB2.layer,
      Layer.succeed(VerdictPort, countingVerdicts),
      Layer.succeed(SteeringTemplateUses, {
        record: () => Effect.void,
        usedBy: () => Effect.succeed([]),
      }),
    );
    const launcherLayer = VerifierLauncher.layer.pipe(Layer.provideMerge(baseLayer));

    return Effect.gen(function* () {
      const digestInfo = yield* Effect.promise(() => computeBuildDirectoryDigest(distDir));
      assert.isNotNull(digestInfo);
      const buildId = TrimmedNonEmptyString.make(digestInfo!.buildId);

      const runners = makeProductionVerifierRunners({
        web: {
          browserDriver: fakeBrowser.service,
          accountProvider: makeFakeWebAccountProvider(),
          targetInspector: {
            inspectTarget: () => Effect.succeed({ headRevision: VALID_HEAD, buildId }),
          },
          serveImmutableBuildDir: true,
        },
        ios: {
          simulatorDriver: makeFakeIosSimulatorDriver().service,
          accountProvider: makeFakeIosAccountProvider(),
        },
        android: {
          emulatorDriver: makeFakeAndroidEmulatorDriver().service,
        },
      });
      assert.strictEqual(runners.verifierRunners.length, 3);

      const plugins = yield* PluginHostPort;
      const verdicts = yield* VerdictPort;
      const launcher = yield* VerifierLauncher.VerifierLauncher;

      yield* plugins.registerPlugin(WEB_VERIFIER_MANIFEST);
      yield* plugins.registerPlugin(IOS_VERIFIER_MANIFEST);
      yield* plugins.registerPlugin(ANDROID_VERIFIER_MANIFEST);
      yield* plugins.bindProject({
        projectId: PROJECT_ID,
        pluginName: WEB_VERIFIER_PLUGIN_NAME,
        enabled: true,
        config: {},
      });

      const criterion = makeWebCriterion("crit:web:archive", "Page renders 'Archive'");
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [criterion],
      });

      const launchResult = yield* launcher.launch({
        runner: runners.get(WEB_VERIFIER_PLUGIN_NAME)!,
        runInput: makeValidWebInput({
          buildId,
          repoPath: TrimmedNonEmptyString.make(tmpRoot),
          criteria: [criterion],
        }),
      });

      assert.isFalse(launchResult.disabled);
      assert.strictEqual(launchResult.submittedVerdicts.length, 1);
      assert.strictEqual(launchResult.submittedVerdicts[0]?.verdict, "pass");
      assert.strictEqual(launchResult.submittedVerdicts[0]?.executed, true);
      // Critical: EXACTLY ONE verdict write per criterion (zero duplicate writes between plugin & VerifierLauncher!).
      assert.strictEqual(verdictSubmitCount, 1);
      // Proof artifacts recorded once (screenshot + dom_snapshot + console_log).
      assert.strictEqual(fakeB2.handles.artifacts.snapshot().length, 3);
      // Immutable candidate server bound ephemeral loopback URL instead of preset port 4173.
      assert.isFalse(fakeBrowser.stats().inspectedUrls[0]?.includes(":4173") ?? true);
    }).pipe(
      Effect.provide(launcherLayer),
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  },
);

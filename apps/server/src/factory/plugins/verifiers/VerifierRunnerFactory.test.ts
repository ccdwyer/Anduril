// @effect-diagnostics nodeBuiltinImport:off -- Uses node:child_process/crypto/fs/os/path for deterministic test workspaces and SHA-256 hashes.
import * as NodeChildProcess from "node:child_process";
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

it.effect(
  "fails closed with missing_candidate_build when serveImmutableBuildDir is enabled and dist/ is missing (H-8)",
  () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-web-missing-dist-"));
    const fakeB2 = makeFakeB2Layer();
    const fakeVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: (inspectInput) => ({
        url: inspectInput.url,
        httpStatus: 200,
        title: "Fallback",
        domHtml: "<html><body>Should never open preset.targetUrl</body></html>",
        visibleText: "Fallback",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 1,
      }),
    });

    return Effect.gen(function* () {
      const runners = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
        web: {
          browserDriver: fakeBrowser.service,
          accountProvider: makeFakeWebAccountProvider(),
          serveImmutableBuildDir: true,
          runPresetBuildCommand: false,
        },
      });
      const webRunner = runners.get(WEB_VERIFIER_PLUGIN_NAME)!;
      const out = (yield* webRunner.run(
        makeValidWebInput({ repoPath: TrimmedNonEmptyString.make(tmpRoot) }),
        {
          env: {},
          templateRef: "verifier@1",
          artifacts: fakeB2.handles.artifacts.service,
          verdicts: fakeVerdicts,
          secretBindings: {},
        },
      )) as ProductionVerifierRunOutput;

      assert.strictEqual(out.blockedReason, "missing_candidate_build");
      assert.strictEqual(out.observations[0]?.verdict, "blocked");
      assert.strictEqual(out.observations[0]?.blockedCause, "build_mismatch");
      // Browser MUST NOT have fallen back to static preset.targetUrl!
      assert.strictEqual(fakeBrowser.stats().inspectedUrls.length, 0);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  },
);

it.effect(
  "always runs buildCommand cleanly even over stale dist/ and verifies hook-produced build: manifest cleanly (H-8 & N-3)",
  () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-web-clean-rebuild-"));
    const git = (args: ReadonlyArray<string>): string =>
      NodeChildProcess.execFileSync("git", [...args], {
        cwd: tmpRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    git(["init", "-b", "main"]);
    // Build script writes fresh content into dist/index.html
    NodeFS.writeFileSync(
      NodePath.join(tmpRoot, "build.mjs"),
      [
        'import * as fs from "node:fs";',
        'fs.mkdirSync("dist", { recursive: true });',
        'fs.writeFileSync("dist/index.html", "<html><head><title>Fresh</title></head><body><h1>FreshBuild</h1></body></html>");',
      ].join("\n"),
    );
    git(["add", "build.mjs"]);
    git(["commit", "-m", "add build script"]);
    const headSha = TrimmedNonEmptyString.make(git(["rev-parse", "HEAD"]));

    // Plant a STALE dist/ directory beforehand to prove H-8 cleans and rebuilds it!
    NodeFS.mkdirSync(NodePath.join(tmpRoot, "dist"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(tmpRoot, "dist", "index.html"),
      "<html><body><h1>StaleDist</h1></body></html>",
    );
    NodeFS.writeFileSync(NodePath.join(tmpRoot, "dist", "stale.txt"), "stale");

    const fakeB2 = makeFakeB2Layer();
    const fakeVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: (inspectInput) => ({
        url: inspectInput.url,
        httpStatus: 200,
        title: "Fresh",
        domHtml: "<html><body><h1>FreshBuild</h1></body></html>",
        visibleText: "FreshBuild",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 1,
      }),
    });

    return Effect.gen(function* () {
      const runners = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
        web: {
          browserDriver: fakeBrowser.service,
          accountProvider: makeFakeWebAccountProvider(),
          serveImmutableBuildDir: true,
          runPresetBuildCommand: true,
        },
      });
      const webRunner = runners.get(WEB_VERIFIER_PLUGIN_NAME)!;
      const hookBuildId = TrimmedNonEmptyString.make(`build:${headSha.slice(0, 12)}:deadbeef1234`);
      const criterion = makeWebCriterion("crit:web:fresh", "Page renders 'FreshBuild'");

      const out = (yield* webRunner.run(
        makeValidWebInput({
          headRevision: headSha,
          buildId: hookBuildId,
          repoPath: TrimmedNonEmptyString.make(tmpRoot),
          preset: {
            ...VALID_WEB_PRESET,
            buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
          },
          criteria: [criterion],
        }),
        {
          env: {},
          templateRef: "verifier@1",
          artifacts: fakeB2.handles.artifacts.service,
          verdicts: fakeVerdicts,
          secretBindings: {},
        },
      )) as ProductionVerifierRunOutput;

      // H-8: Stale dist/ was removed and freshly rebuilt via `node build.mjs`!
      assert.isFalse(NodeFS.existsSync(NodePath.join(tmpRoot, "dist", "stale.txt")));
      assert.include(
        NodeFS.readFileSync(NodePath.join(tmpRoot, "dist", "index.html"), "utf8"),
        "FreshBuild",
      );
      // N-3: Hook-produced `build:` manifest verified cleanly with ZERO `build_mismatch`!
      assert.isUndefined(out.blockedReason);
      assert.strictEqual(out.observations[0]?.verdict, "pass");
      assert.strictEqual(out.observations[0]?.executed, true);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  },
);

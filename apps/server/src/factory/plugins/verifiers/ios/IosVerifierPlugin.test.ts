// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 hashes for test criteria.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Creates temp .app bundle fixtures to verify Info.plist + binary digest logic.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins temp directory paths in tests.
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
  type IosVerifierPresetConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeB2Layer } from "../../../b2/fakes/FakeB2Ports.ts";
import { ArtifactStorePort } from "../../../b2/ports/ArtifactStorePort.ts";
import { VerdictPort } from "../../../b2/ports/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import {
  IosAccountProvider,
  layerFakeIosAccountProvider,
  layerLiveIosAccountProvider,
  makeFakeIosAccountProvider,
  makeLiveIosAccountProvider,
} from "./IosAccountProvider.ts";
import { makeFakeIosSimulatorDriver, makeSimctlIosSimulatorDriver } from "./IosSimulatorDriver.ts";
import * as IosVerifierPlugin from "./IosVerifierPlugin.ts";
import { IOS_VERIFIER_MANIFEST } from "./manifest.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:ios-1");
const RUN_ID = FactoryRunId.make("run:ios-1");
const STEP_ID = FactoryStepId.make("step:ios-verify");
const ATTEMPT_ID = FactoryAttemptId.make("attempt:ios-1");
const PROJECT_ID = ProjectId.make("proj:expo-blank");
const INTENT_REV = FactoryIntentRevision.make(1);
const OWNER = SteeringAuthorId.make("environment-owner");
const HEAD_REV = TrimmedNonEmptyString.make("fedcba9876543210fedcba9876543210fedcba98");
const BUILD_ID = TrimmedNonEmptyString.make("ios-sim-build:aabbccddeeff001122334455");

const PUBLIC_EXPO_PRESET: IosVerifierPresetConfig = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("expo-ios-blank"),
  platform: "ios",
  buildCommand: TrimmedNonEmptyString.make(
    "npx expo prebuild --platform ios --no-install && xcodebuild -workspace ios/App.xcworkspace -scheme App -configuration Release -sdk iphonesimulator",
  ),
  bundleId: TrimmedNonEmptyString.make("com.example.expoblank"),
  appLinkSchemes: [TrimmedNonEmptyString.make("expoblank")],
  launchUrl: TrimmedNonEmptyString.make("expoblank://home"),
  simulatorDriver: "simctl",
  resetMode: "uninstall_reinstall",
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 60_000,
};

const makeIosCriterion = (id: string, title: string, expectationText: string): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: INTENT_REV,
  platform: "ios",
  title: TrimmedNonEmptyString.make(title),
  expectationText: TrimmedNonEmptyString.make(expectationText),
  textSha256: sha256(expectationText),
  scopeStepIds: [STEP_ID],
  createdAtMs: 1_700_000_000_000,
});

it("exposes the B2-6 plugin manifest with local simulator capabilities and zero EAS/publication secrets", () => {
  assert.strictEqual(IOS_VERIFIER_MANIFEST.name, "factory.verifier.ios");
  assert.strictEqual(IOS_VERIFIER_MANIFEST.version, "1.0.0");
  assert.strictEqual(IOS_VERIFIER_MANIFEST.kind, "verifier");
  assert.deepStrictEqual(
    [...IOS_VERIFIER_MANIFEST.capabilities],
    ["ios.simulator", "evidence.write"],
  );
  assert.deepStrictEqual([...IOS_VERIFIER_MANIFEST.secretNames], []);
});

it("computes deterministic ios-sim-build digest from Info.plist and app binary", () => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-app-digest-"));
  const appDir = NodePath.join(tmpDir, "DemoApp.app");
  try {
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(appDir, "Info.plist"),
      `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.example.expoblank</string>
        <key>CFBundleExecutable</key><string>DemoApp</string>
        <key>CFBundleShortVersionString</key><string>1.0.0</string>
      </dict></plist>`,
    );
    NodeFS.writeFileSync(NodePath.join(appDir, "DemoApp"), Buffer.from("binary-v1"));

    const first = IosVerifierPlugin.computeIosAppBuildIdentity(appDir, "fallback.id");
    const second = IosVerifierPlugin.computeIosAppBuildIdentity(appDir, "fallback.id");
    assert.strictEqual(first.buildId, second.buildId);
    assert.match(first.buildId, /^ios-sim-build:[a-f0-9]{24}$/);
    assert.strictEqual(first.bundleId, "com.example.expoblank");
    assert.strictEqual(first.runtimeVersion, "1.0.0");

    // Mutating the binary must change buildId deterministically.
    NodeFS.writeFileSync(NodePath.join(appDir, "DemoApp"), Buffer.from("binary-v2"));
    const third = IosVerifierPlugin.computeIosAppBuildIdentity(appDir, "fallback.id");
    assert.notStrictEqual(third.buildId, first.buildId);
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it.effect(
  "verifies local simulator .app, binds 8-field artifacts with ios_simulator_build provenance, and accepts run",
  () => {
    const fakeB2 = makeFakeB2Layer();
    const fakeSim = makeFakeIosSimulatorDriver({
      simulatorUdid: "SIM-UDID-TEST-42",
      inspect: () => ({
        simulatorUdid: "SIM-UDID-TEST-42",
        bundleId: "com.example.expoblank",
        launchUrl: "expoblank://home",
        activeScreen: "Home",
        visibleTexts: ["Welcome to Expo"],
        accessibilityTree: [
          {
            role: "staticText",
            label: "Welcome to Expo",
            enabled: true,
            visible: true,
          },
        ],
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 2,
      }),
    });
    const testLayer = IosVerifierPlugin.layer.pipe(
      Layer.provideMerge(fakeB2.layer),
      Layer.provideMerge(fakeSim.layer),
      Layer.provideMerge(layerFakeIosAccountProvider()),
      Layer.provideMerge(
        IosVerifierPlugin.layerFakeIosAppTargetInspector(() => ({
          headRevision: HEAD_REV,
          buildId: BUILD_ID,
          appPath: "/workspace/expo-blank/ios/build/App.app",
          bundleId: "com.example.expoblank",
          binaryKind: "ios_simulator_build",
          runtimeVersion: "1.0.0",
        })),
      ),
    );

    return Effect.gen(function* () {
      const verdictPort = yield* VerdictPort;
      const artifactStore = yield* ArtifactStorePort;
      const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
      const criterion = makeIosCriterion(
        "crit:ios:home",
        "Home screen renders",
        "App displays 'Welcome to Expo' with zero crashes.",
      );
      yield* verdictPort.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [criterion],
      });

      const output = yield* plugin.verify({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        intentRevision: INTENT_REV,
        headRevision: HEAD_REV,
        buildId: BUILD_ID,
        repoPath: TrimmedNonEmptyString.make("/workspace/expo-blank"),
        viewers: [OWNER],
        criteria: [criterion],
        preset: PUBLIC_EXPO_PRESET,
      });

      assert.strictEqual(output.pluginName, "factory.verifier.ios");
      assert.strictEqual(output.templateRef, B2_TEMPLATE_REFS.verifier);
      assert.strictEqual(output.observations[0]?.verdict, "pass");
      assert.strictEqual(output.observations[0]?.artifactIds.length, 3);

      const artifacts = fakeB2.handles.artifacts.snapshot();
      assert.strictEqual(artifacts.length, 3);
      const a11yArtifact = artifacts.find((art) => art.kind === "accessibility_tree");
      assert.isDefined(a11yArtifact);
      const readA11y = yield* artifactStore.readBytes(a11yArtifact!.artifactId, OWNER);
      const decodedA11y = JSON.parse(new TextDecoder().decode(readA11y.bytes)) as {
        readonly binaryKind: string;
        readonly simulatorUdid: string;
      };
      assert.strictEqual(decodedA11y.binaryKind, "ios_simulator_build");
      assert.strictEqual(decodedA11y.simulatorUdid, "SIM-UDID-TEST-42");

      const evaluation = yield* verdictPort.evaluateRun({ requestId: REQUEST_ID, runId: RUN_ID });
      assert.strictEqual(evaluation.acceptance.accepted, true);
      assert.strictEqual(fakeSim.stats().resets.length, 1);
      assert.strictEqual(fakeSim.stats().resets[0]?.resetMode, "uninstall_reinstall");
      assert.strictEqual(fakeSim.stats().launches[0]?.launchUrl, "expoblank://home");
      assert.strictEqual(fakeSim.stats().closedSessions, 1);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect(
  "blocks on head mismatch, buildId mismatch, disallowed scheme, boot failure, or 0 assertions",
  () => {
    const runScenario = (opts: {
      readonly headRevision?: string;
      readonly buildId?: string;
      readonly launchUrl?: string;
      readonly failBootWith?: string;
      readonly assertionsExecuted?: number;
    }) => {
      const fakeB2 = makeFakeB2Layer();
      const fakeSim = makeFakeIosSimulatorDriver({
        ...(opts.failBootWith !== undefined ? { failBootWith: opts.failBootWith } : {}),
        inspect: () => ({
          simulatorUdid: "SIM-UDID-1",
          bundleId: "com.example.expoblank",
          launchUrl: null,
          activeScreen: "Home",
          visibleTexts: ["Welcome"],
          accessibilityTree: [],
          crashReports: [],
          consoleErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES,
          assertionsExecuted: opts.assertionsExecuted ?? 1,
        }),
      });
      const testLayer = IosVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(fakeSim.layer),
        Layer.provideMerge(layerFakeIosAccountProvider()),
        Layer.provideMerge(
          IosVerifierPlugin.layerFakeIosAppTargetInspector(() => ({
            headRevision: opts.headRevision ?? HEAD_REV,
            buildId: opts.buildId ?? BUILD_ID,
            appPath: "/workspace/expo-blank/ios/build/App.app",
            bundleId: "com.example.expoblank",
            binaryKind: "ios_simulator_build",
            runtimeVersion: "1.0.0",
          })),
        ),
      );
      return Effect.gen(function* () {
        const verdictPort = yield* VerdictPort;
        const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
        const criterion = makeIosCriterion("crit:ios:1", "Home", "Displays 'Welcome'");
        yield* verdictPort.freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: INTENT_REV,
          criteria: [criterion],
        });
        return yield* plugin.verify({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_ID,
          attemptId: ATTEMPT_ID,
          projectId: PROJECT_ID,
          intentRevision: INTENT_REV,
          headRevision: HEAD_REV,
          buildId: BUILD_ID,
          repoPath: TrimmedNonEmptyString.make("/workspace/expo-blank"),
          viewers: [OWNER],
          criteria: [criterion],
          preset: {
            ...PUBLIC_EXPO_PRESET,
            ...(opts.launchUrl !== undefined
              ? { launchUrl: TrimmedNonEmptyString.make(opts.launchUrl) }
              : {}),
          },
        });
      }).pipe(Effect.provide(testLayer));
    };

    return Effect.gen(function* () {
      const badHead = yield* runScenario({
        headRevision: "0000000000000000000000000000000000000000",
      });
      assert.strictEqual(badHead.observations[0]?.verdict, "blocked");
      assert.strictEqual(badHead.observations[0]?.blockedCause, "head_mismatch");

      const badBuild = yield* runScenario({ buildId: "ios-sim-build:stale" });
      assert.strictEqual(badBuild.observations[0]?.verdict, "blocked");
      assert.strictEqual(badBuild.observations[0]?.blockedCause, "build_mismatch");

      const badScheme = yield* runScenario({ launchUrl: "unlistedscheme://open" });
      assert.strictEqual(badScheme.observations[0]?.verdict, "blocked");
      assert.strictEqual(badScheme.observations[0]?.blockedCause, "driver_unavailable");

      const bootFail = yield* runScenario({ failBootWith: "No iOS runtime available" });
      assert.strictEqual(bootFail.observations[0]?.verdict, "blocked");
      assert.strictEqual(bootFail.observations[0]?.blockedCause, "driver_unavailable");

      const zeroChecks = yield* runScenario({ assertionsExecuted: 0 });
      assert.strictEqual(zeroChecks.observations[0]?.verdict, "blocked");
      assert.strictEqual(zeroChecks.observations[0]?.blockedCause, "no_check_executed");
    });
  },
);

it.effect("marks criterion fail when simulator crashes or misses expected label", () => {
  const fakeB2 = makeFakeB2Layer();
  const fakeSim = makeFakeIosSimulatorDriver({
    inspect: () => ({
      simulatorUdid: "SIM-UDID-CRASH",
      bundleId: "com.example.expoblank",
      launchUrl: "expoblank://home",
      activeScreen: "CrashScreen",
      visibleTexts: ["Unhandled Error"],
      accessibilityTree: [],
      crashReports: ["NSInvalidArgumentException: unrecognized selector"],
      consoleErrors: [],
      layoutIssues: [],
      screenshotPng: MINIMAL_PNG_BYTES,
      assertionsExecuted: 1,
    }),
  });
  const testLayer = IosVerifierPlugin.layer.pipe(
    Layer.provideMerge(fakeB2.layer),
    Layer.provideMerge(fakeSim.layer),
    Layer.provideMerge(layerFakeIosAccountProvider()),
    Layer.provideMerge(
      IosVerifierPlugin.layerFakeIosAppTargetInspector(() => ({
        headRevision: HEAD_REV,
        buildId: BUILD_ID,
        appPath: "/workspace/expo-blank/ios/build/App.app",
        bundleId: "com.example.expoblank",
        binaryKind: "ios_simulator_build",
        runtimeVersion: "1.0.0",
      })),
    ),
  );

  return Effect.gen(function* () {
    const verdictPort = yield* VerdictPort;
    const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
    const criterion = makeIosCriterion("crit:ios:home", "Home", "Displays 'Welcome to Expo'");
    yield* verdictPort.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: INTENT_REV,
      criteria: [criterion],
    });
    const output = yield* plugin.verify({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      stepId: STEP_ID,
      attemptId: ATTEMPT_ID,
      projectId: PROJECT_ID,
      intentRevision: INTENT_REV,
      headRevision: HEAD_REV,
      buildId: BUILD_ID,
      repoPath: TrimmedNonEmptyString.make("/workspace/expo-blank"),
      viewers: [OWNER],
      criteria: [criterion],
      preset: PUBLIC_EXPO_PRESET,
    });
    assert.strictEqual(output.observations[0]?.verdict, "fail");
    assert.include(output.observations[0]?.observed ?? "", "crash reports");
    const evaluation = yield* verdictPort.evaluateRun({ requestId: REQUEST_ID, runId: RUN_ID });
    assert.strictEqual(evaluation.acceptance.accepted, false);
  }).pipe(Effect.provide(testLayer));
});

it.effect(
  "exposes live Wave 2 iOS layers, account provider (mode: none), and direct evaluator",
  () =>
    Effect.gen(function* () {
      assert.isDefined(makeSimctlIosSimulatorDriver());
      assert.isDefined(IosVerifierPlugin.layerLiveIosAppTargetInspector);
      assert.isDefined(makeLiveIosAccountProvider());
      assert.isDefined(makeFakeIosAccountProvider());

      const ctx = yield* Effect.gen(function* () {
        const provider = yield* IosAccountProvider;
        return yield* provider.prepare({
          config: { mode: "none" },
          login: { mode: "none" },
          repoPath: "/workspace/expo-blank",
        });
      }).pipe(Effect.provide(layerLiveIosAccountProvider));
      assert.strictEqual(ctx.mode, "none");
      assert.strictEqual(ctx.loginMode, "none");

      const criterion = makeIosCriterion("crit:ios:direct", "Direct", "Displays 'Ready'");
      const result = IosVerifierPlugin.evaluateIosCriterionObservation(criterion, {
        simulatorUdid: "SIM-1",
        bundleId: "com.example.expoblank",
        launchUrl: null,
        activeScreen: "Home",
        visibleTexts: ["Ready"],
        accessibilityTree: [],
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
      });
      assert.strictEqual(result.verdict, "pass");

      // S1-05: Negative criterion on empty observation & criterion without quoted tokens yield blocked.
      const negativeCrit = makeIosCriterion(
        "crit:ios:neg",
        "No error shown",
        "Cart does not show 'Error'",
      );
      const emptyObsNeg = IosVerifierPlugin.evaluateIosCriterionObservation(negativeCrit, {
        simulatorUdid: "SIM-1",
        bundleId: "com.example.expoblank",
        launchUrl: null,
        activeScreen: "Home",
        visibleTexts: [],
        accessibilityTree: [],
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
      });
      assert.strictEqual(emptyObsNeg.verdict, "blocked");
      assert.strictEqual(emptyObsNeg.blockedCause, "no_check_executed");

      const vacuousIos = IosVerifierPlugin.evaluateIosCriterionObservation(
        makeIosCriterion("crit:ios:vac", "Looks good", "App renders cleanly"),
        {
          simulatorUdid: "SIM-1",
          bundleId: "com.example.expoblank",
          launchUrl: null,
          activeScreen: "Home",
          visibleTexts: ["Welcome"],
          accessibilityTree: [],
          crashReports: [],
          consoleErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES,
        },
      );
      assert.strictEqual(vacuousIos.verdict, "blocked");
      assert.strictEqual(vacuousIos.blockedCause, "no_check_executed");

      // S1-11: simctl driver refuses missing simulatorUdid (no implicit "booted") and disallowed toolPaths.
      const simctlDriver = makeSimctlIosSimulatorDriver();
      const missingUdidErr = yield* Effect.flip(
        simctlDriver.openSession({ preset: PUBLIC_EXPO_PRESET, timeoutMs: 5_000 }),
      );
      assert.strictEqual(missingUdidErr.reason, "boot_failed");

      const badXcrunErr = yield* Effect.flip(
        simctlDriver.openSession({
          preset: {
            ...PUBLIC_EXPO_PRESET,
            simulatorUdid: TrimmedNonEmptyString.make("SIM-UDID-1"),
            toolPaths: { xcrun: TrimmedNonEmptyString.make("/tmp/x") },
          },
          timeoutMs: 5_000,
        }),
      );
      assert.strictEqual(badXcrunErr.reason, "boot_failed");
    }),
);

it("changes buildId deterministically on JS / Expo / Hermes / EXUpdates resource-only changes", () => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-expo-js-digest-"));
  const appDir = NodePath.join(tmpDir, "ExpoApp.app");
  try {
    NodeFS.mkdirSync(NodePath.join(appDir, "EXUpdates"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(appDir, "Info.plist"),
      `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.example.expoblank</string>
        <key>CFBundleExecutable</key><string>ExpoApp</string>
        <key>CFBundleShortVersionString</key><string>1.2.0</string>
      </dict></plist>`,
    );
    NodeFS.writeFileSync(NodePath.join(appDir, "ExpoApp"), Buffer.from("native-binary-unchanged"));
    NodeFS.writeFileSync(NodePath.join(appDir, "main.jsbundle"), Buffer.from("console.log('v1');"));
    NodeFS.writeFileSync(NodePath.join(appDir, "Expo.plist"), "<plist><dict/></plist>");
    NodeFS.writeFileSync(NodePath.join(appDir, "app.manifest"), '{"version":"1"}');
    NodeFS.writeFileSync(
      NodePath.join(appDir, "EXUpdates", "bundle.hbc"),
      Buffer.from("hermes-v1"),
    );

    const baseline = IosVerifierPlugin.computeIosAppBuildIdentity(appDir, "fallback.id");
    assert.include(baseline.hashedComponents, "main.jsbundle");
    assert.include(baseline.hashedComponents, "Expo.plist");
    assert.include(baseline.hashedComponents, "app.manifest");
    assert.include(baseline.hashedComponents, "EXUpdates/bundle.hbc");

    // Mutate only main.jsbundle (native binary + Info.plist identical).
    NodeFS.writeFileSync(NodePath.join(appDir, "main.jsbundle"), Buffer.from("console.log('v2');"));
    const afterJsChange = IosVerifierPlugin.computeIosAppBuildIdentity(appDir, "fallback.id");
    assert.notStrictEqual(afterJsChange.buildId, baseline.buildId);

    // Mutate only EXUpdates Hermes bytecode asset.
    NodeFS.writeFileSync(
      NodePath.join(appDir, "EXUpdates", "bundle.hbc"),
      Buffer.from("hermes-v2"),
    );
    const afterHermesChange = IosVerifierPlugin.computeIosAppBuildIdentity(appDir, "fallback.id");
    assert.notStrictEqual(afterHermesChange.buildId, afterJsChange.buildId);

    // Mutate only Expo.plist.
    NodeFS.writeFileSync(
      NodePath.join(appDir, "Expo.plist"),
      "<plist><dict><key>EXUpdatesURL</key><string>https://u.expo.dev/test</string></dict></plist>",
    );
    const afterExpoPlistChange = IosVerifierPlugin.computeIosAppBuildIdentity(
      appDir,
      "fallback.id",
    );
    assert.notStrictEqual(afterExpoPlistChange.buildId, afterHermesChange.buildId);
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it.effect(
  "returns structured markDispositions (changed | unchanged | unchecked) in output and evidence metadata",
  () => {
    const fakeB2 = makeFakeB2Layer();
    const fakeSim = makeFakeIosSimulatorDriver({
      simulatorUdid: "SIM-UDID-MARKS",
      inspect: () => ({
        simulatorUdid: "SIM-UDID-MARKS",
        bundleId: "com.example.expoblank",
        launchUrl: "expoblank://home",
        activeScreen: "Home",
        visibleTexts: ["Archive", "Legacy Banner"],
        accessibilityTree: [
          { role: "button", label: "Archive", enabled: true, visible: true },
          { role: "staticText", label: "Legacy Banner", enabled: true, visible: true },
        ],
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
      }),
    });
    const testLayer = IosVerifierPlugin.layer.pipe(
      Layer.provideMerge(fakeB2.layer),
      Layer.provideMerge(fakeSim.layer),
      Layer.provideMerge(layerFakeIosAccountProvider()),
      Layer.provideMerge(
        IosVerifierPlugin.layerFakeIosAppTargetInspector(() => ({
          headRevision: HEAD_REV,
          buildId: BUILD_ID,
          appPath: "/workspace/expo-blank/ios/build/App.app",
          bundleId: "com.example.expoblank",
          binaryKind: "ios_simulator_build",
          runtimeVersion: "1.0.0",
        })),
      ),
    );

    return Effect.gen(function* () {
      const verdictPort = yield* VerdictPort;
      const artifactStore = yield* ArtifactStorePort;
      const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
      const criterion = makeIosCriterion(
        "crit:ios:archive",
        "Archive button visible",
        "Home screen displays 'Archive'",
      );
      yield* verdictPort.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [criterion],
      });

      const output = yield* plugin.verify({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        intentRevision: INTENT_REV,
        headRevision: HEAD_REV,
        buildId: BUILD_ID,
        repoPath: TrimmedNonEmptyString.make("/workspace/expo-blank"),
        viewers: [OWNER],
        criteria: [criterion],
        preset: PUBLIC_EXPO_PRESET,
        marks: [
          {
            markId: "mark-1",
            note: "Rename button to 'Archive'",
            region: { x: 0.2, y: 0.5, width: 0.3, height: 0.1 },
          },
          {
            markId: "mark-2",
            note: "Remove 'Legacy Banner' from header",
            region: { x: 0.1, y: 0.1 },
          },
          {
            markId: "mark-3",
            note: "Adjust icon spacing slightly",
          },
        ],
      });

      // Criterion passes on its own Expects; marks do not override criterion verdict.
      assert.strictEqual(output.observations[0]?.verdict, "pass");
      assert.isDefined(output.markDispositions);
      assert.strictEqual(output.markDispositions?.length, 3);
      assert.strictEqual(output.markDispositions?.[0]?.status, "changed");
      assert.strictEqual(output.markDispositions?.[1]?.status, "unchanged");
      assert.strictEqual(output.markDispositions?.[2]?.status, "unchecked");

      // Verify markDispositions persisted inside accessibility_tree proof artifact.
      const a11yArt = fakeB2.handles.artifacts
        .snapshot()
        .find((art) => art.kind === "accessibility_tree");
      assert.isDefined(a11yArt);
      const bytes = yield* artifactStore.readBytes(a11yArt!.artifactId, OWNER);
      const decoded = JSON.parse(new TextDecoder().decode(bytes.bytes)) as {
        readonly markDispositions?: ReadonlyArray<{
          readonly markId: string;
          readonly status: string;
        }>;
      };
      assert.strictEqual(decoded.markDispositions?.length, 3);
      assert.strictEqual(decoded.markDispositions?.[0]?.status, "changed");
      assert.strictEqual(decoded.markDispositions?.[1]?.status, "unchanged");
      assert.strictEqual(decoded.markDispositions?.[2]?.status, "unchecked");
    }).pipe(Effect.provide(testLayer));
  },
);

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 hashes for test criteria.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates temp .app bundle fixtures to verify Info.plist + binary digest logic.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins temp directory paths in tests.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { IosVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeB2Layer } from "../../../verification/fakes/FakeVerificationPorts.ts";
import { ArtifactStorePort } from "../../../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../../../evidence/verdicts/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import {
  evaluateReviewNote,
  recordedScreenText,
  type MobileJudgingContext,
  type ScreenText,
} from "../VerifierAssertions.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import {
  IosAccountProvider,
  layerFakeIosAccountProvider,
  layerLiveIosAccountProvider,
  makeFakeIosAccountProvider,
  makeLiveIosAccountProvider,
} from "./IosAccountProvider.ts";
import {
  IosSimulatorDriver,
  makeFakeIosSimulatorDriver,
  makeSimctlIosSimulatorDriver,
  parseAxSnapshotJson,
  parseWdaSourceTree,
  type IosSimulatorObservation,
} from "./IosSimulatorDriver.ts";
import * as IosVerifierPlugin from "./IosVerifierPlugin.ts";
import { IOS_VERIFIER_MANIFEST } from "./manifest.ts";
import { REGISTRY_TOKEN_SECRET } from "../MobileBuild.ts";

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
  assert.strictEqual(IOS_VERIFIER_MANIFEST.version, "1.3.0");
  assert.property(IOS_VERIFIER_MANIFEST.configSchema.properties ?? {}, "signIn");
  assert.property(IOS_VERIFIER_MANIFEST.configSchema.properties ?? {}, "session");
  assert.property(IOS_VERIFIER_MANIFEST.configSchema.properties ?? {}, "sourcePaths");
  assert.property(IOS_VERIFIER_MANIFEST.configSchema.properties ?? {}, "wdaPort");
  assert.strictEqual(IOS_VERIFIER_MANIFEST.kind, "verifier");
  assert.deepStrictEqual(
    [...IOS_VERIFIER_MANIFEST.capabilities],
    ["ios.simulator", "evidence.write"],
  );
  // A private registry's read token, then the test account and session token a project binds;
  // never an EAS or publication credential.
  assert.deepStrictEqual(
    [...IOS_VERIFIER_MANIFEST.secretNames],
    [REGISTRY_TOKEN_SECRET, "SIGN_IN_USERNAME", "SIGN_IN_PASSWORD", "SESSION_TOKEN"],
  );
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

    const first = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    const second = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.strictEqual(first.buildId, second.buildId);
    assert.match(first.buildId, /^ios-sim-build:[a-f0-9]{24}$/);
    assert.strictEqual(first.bundleId, "com.example.expoblank");
    assert.strictEqual(first.appVersion, "1.0.0");

    // Mutating the binary must change buildId deterministically.
    NodeFS.writeFileSync(NodePath.join(appDir, "DemoApp"), Buffer.from("binary-v2"));
    const third = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.notStrictEqual(third.buildId, first.buildId);

    const strings = NodePath.join(appDir, "en.lproj", "Localizable.strings");
    NodeFS.mkdirSync(NodePath.dirname(strings));
    NodeFS.writeFileSync(strings, '"save" = "Save";');
    NodeFS.writeFileSync(NodePath.join(appDir, "Assets.car"), "icons-v1");
    const original = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    NodeFS.writeFileSync(strings, '"save" = "Save changes";');
    const renamed = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    NodeFS.writeFileSync(NodePath.join(appDir, "Assets.car"), "icons-v2");
    const redesigned = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.strictEqual(new Set([original.buildId, renamed.buildId, redesigned.buildId]).size, 3);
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
        foregroundBundleId: "com.example.expoblank",
        appProcessAlive: true,
        screenshotPng: MINIMAL_PNG_BYTES,
        inspector: { name: "WebDriverAgent", version: "16.15.3" },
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
          appVersion: "1.0.0",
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
        readonly assertionsExecuted: number;
        readonly inspector: unknown;
      };
      assert.strictEqual(decodedA11y.assertionsExecuted, 2);
      assert.deepStrictEqual(decodedA11y.inspector, {
        name: "WebDriverAgent",
        version: "16.15.3",
      });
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
      readonly observedBundle?: string;
      readonly targetBundle?: string;
      readonly sessionDevice?: string;
      readonly observedDevice?: string;
      readonly screenshotPng?: Uint8Array;
      readonly mark?: string | null;
      readonly observedLaunch?: string;
      readonly foreground?: string;
    }) => {
      const fakeB2 = makeFakeB2Layer();
      const fakeSim = makeFakeIosSimulatorDriver({
        simulatorUdid: opts.sessionDevice ?? "SIM-UDID-1",
        ...(opts.failBootWith !== undefined ? { failBootWith: opts.failBootWith } : {}),
        inspect: (inspection) => ({
          simulatorUdid: opts.observedDevice ?? opts.sessionDevice ?? "SIM-UDID-1",
          bundleId: opts.observedBundle ?? inspection.bundleId,
          launchUrl: opts.observedLaunch ?? inspection.launchUrl,
          activeScreen: "Home",
          visibleTexts: ["Welcome", "Old profile"],
          accessibilityTree: [
            { role: "staticText", label: "Welcome", enabled: true, visible: true },
          ],
          crashReports: [],
          consoleErrors: [],
          layoutIssues: [],
          foregroundBundleId: opts.foreground ?? opts.observedBundle ?? inspection.bundleId,
          appProcessAlive: true,
          screenshotPng: opts.screenshotPng ?? MINIMAL_PNG_BYTES,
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
            bundleId: opts.targetBundle ?? "com.example.expoblank",
            binaryKind: "ios_simulator_build",
            appVersion: "1.0.0",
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
          ...(opts.mark === null
            ? {}
            : { marks: [{ markId: "home", note: opts.mark ?? 'Show "Welcome"' }] }),
          preset: {
            ...PUBLIC_EXPO_PRESET,
            simulatorUdid: TrimmedNonEmptyString.make("SIM-UDID-1"),
            ...(opts.launchUrl !== undefined
              ? { launchUrl: TrimmedNonEmptyString.make(opts.launchUrl) }
              : {}),
          },
        });
        const store = yield* ArtifactStorePort;
        const recorded = yield* store.listByRequest(REQUEST_ID, OWNER);
        return { ...output, artifactKinds: recorded.map((artifact) => artifact.kind) };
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

      for (const assertionsExecuted of [0, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const invalid = yield* runScenario({ assertionsExecuted });
        assert.strictEqual(invalid.observations[0]?.verdict, "blocked", String(assertionsExecuted));
        assert.strictEqual(invalid.observations[0]?.blockedCause, "no_check_executed");
      }
      assert.strictEqual((yield* runScenario({ mark: null })).observations[0]?.verdict, "pass");
      // Without the reviewed screenshot's screen text, a mark the screen already satisfies is not
      // credited; the criterion waits as not checked rather than reading as a broken build.
      const uncompared = yield* runScenario({});
      assert.strictEqual(uncompared.markDispositions?.[0]?.status, "unchecked");
      assert.include(uncompared.markDispositions?.[0]?.reason ?? "", "reviewed screenshot");
      assert.strictEqual(uncompared.observations[0]?.verdict, "blocked");
      assert.strictEqual(uncompared.observations[0]?.blockedCause, "no_check_executed");
      assert.include(uncompared.observations[0]?.observed ?? "", "screenshot of the current build");
      for (const mark of ['Show "Old profile"', 'Remove "Old profile"']) {
        const stale = yield* runScenario({ mark });
        assert.strictEqual(stale.markDispositions?.[0]?.status, "unchanged", mark);
        assert.strictEqual(stale.observations[0]?.verdict, "fail", mark);
      }
      // A truncated screenshot is never kept as proof; what was read still is, for audit (E10).
      const partial = yield* runScenario({ screenshotPng: MINIMAL_PNG_BYTES.slice(0, -12) });
      assert.strictEqual(partial.observations[0]?.blockedCause, "missing_artifact");
      assert.strictEqual(partial.markDispositions?.[0]?.status, "unchecked");
      assert.deepStrictEqual(partial.artifactKinds, ["accessibility_tree", "crash_log"]);
      assert.lengthOf(partial.observations[0]?.artifactIds ?? [], 2);
      // A blocked read keeps its screenshot and tree (E10).
      const prompted = yield* runScenario({ foreground: "com.apple.springboard", mark: null });
      assert.strictEqual(prompted.observations[0]?.verdict, "blocked");
      assert.include(
        prompted.observations[0]?.observed ?? "",
        "com.apple.springboard was in front",
      );
      assert.deepStrictEqual(prompted.artifactKinds, [
        "screenshot",
        "accessibility_tree",
        "crash_log",
      ]);
      assert.lengthOf(prompted.observations[0]?.artifactIds ?? [], 3);
      for (const changed of [
        { observedBundle: "com.example.other" },
        { targetBundle: "com.example.other" },
        { sessionDevice: "SIM-UDID-OTHER" },
        { observedDevice: "SIM-UDID-OTHER" },
        { observedLaunch: "expoblank://other" },
      ]) {
        const wrongApp = (yield* runScenario(changed)).observations[0];
        assert.strictEqual(wrongApp?.verdict, "blocked");
        assert.strictEqual(wrongApp?.blockedCause, "build_mismatch");
        assert.deepStrictEqual(wrongApp?.artifactIds, []);
      }
    });
  },
);

it.effect("marks criterion fail when simulator crashes or misses expected label", () => {
  const fakeB2 = makeFakeB2Layer();
  const fakeSim = makeFakeIosSimulatorDriver({
    simulatorUdid: "SIM-UDID-CRASH",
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
      foregroundBundleId: "com.example.expoblank",
      appProcessAlive: true,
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
        appVersion: "1.0.0",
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
      const textOnly = {
        simulatorUdid: "SIM-1",
        bundleId: "com.example.expoblank",
        launchUrl: null,
        activeScreen: "Home",
        visibleTexts: ["Ready"],
        accessibilityTree: [],
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        foregroundBundleId: "com.example.expoblank",
        appProcessAlive: true,
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
      };
      const ready = { role: "staticText", label: "Ready", visible: true, enabled: true };
      for (const accessibilityTree of [[], [{ ...ready, visible: false }]]) {
        const result = IosVerifierPlugin.evaluateIosCriterionObservation(criterion, {
          ...textOnly,
          accessibilityTree,
        });
        assert.strictEqual(result.verdict, "blocked");
        assert.isFalse(result.executed);
      }
      assert.strictEqual(
        IosVerifierPlugin.evaluateIosCriterionObservation(criterion, {
          ...textOnly,
          accessibilityTree: [ready],
        }).verdict,
        "pass",
      );
      const explicitError = IosVerifierPlugin.evaluateIosCriterionObservation(
        makeIosCriterion("crit:ios:error", "Ready", 'Displays "Ready" and does not show "Error"'),
        { ...textOnly, visibleTexts: ["Ready", "Error"], accessibilityTree: [ready] },
      );
      assert.strictEqual(explicitError.verdict, "fail");
      const splitError = IosVerifierPlugin.evaluateIosCriterionObservation(
        makeIosCriterion(
          "crit:ios:split",
          "Ready",
          'Displays "Ready" and does not show "Payment failed"',
        ),
        {
          ...textOnly,
          accessibilityTree: [ready, { ...ready, label: "Payment\nfailed" }],
        },
      );
      assert.strictEqual(splitError.verdict, "fail");

      // A blank screen still carries the application root, whose label is the app's name.
      const appName = makeIosCriterion("crit:ios:app-name", "Name", 'Displays "Checkout"');
      for (const role of ["XCUIElementTypeApplication", "Application", "AXApplication"]) {
        const root = { role, label: "Checkout", visible: true, enabled: true };
        const window = { role: "XCUIElementTypeWindow", label: "", visible: true, enabled: true };
        const blank = { ...textOnly, visibleTexts: ["Checkout"] };
        const rootOnly = IosVerifierPlugin.evaluateIosCriterionObservation(appName, {
          ...blank,
          accessibilityTree: [root, window],
        });
        assert.strictEqual(rootOnly.verdict, "blocked", role);
        assert.strictEqual(rootOnly.blockedCause, "no_check_executed");
        assert.strictEqual(
          IosVerifierPlugin.evaluateIosCriterionObservation(appName, {
            ...blank,
            accessibilityTree: [root, window, { ...ready, label: "Pay" }],
          }).verdict,
          "fail",
          role,
        );
        // Nothing but the app's name is the launch screen, whatever the criterion asks (issue 4).
        const splash = IosVerifierPlugin.evaluateIosCriterionObservation(appName, {
          ...blank,
          accessibilityTree: [root, window, { ...ready, label: "Checkout" }],
        });
        assert.strictEqual(splash.verdict, "blocked", role);
        assert.include(splash.observedSummary, 'still starting: the screen showed only "Checkout"');
      }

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
        foregroundBundleId: "com.example.expoblank",
        appProcessAlive: true,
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
          foregroundBundleId: "com.example.expoblank",
          appProcessAlive: true,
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

    const baseline = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.include(baseline.hashedComponents, "main.jsbundle");
    assert.include(baseline.hashedComponents, "Expo.plist");
    assert.include(baseline.hashedComponents, "app.manifest");
    assert.include(baseline.hashedComponents, "EXUpdates/bundle.hbc");

    // Mutate only main.jsbundle (native binary + Info.plist identical).
    NodeFS.writeFileSync(NodePath.join(appDir, "main.jsbundle"), Buffer.from("console.log('v2');"));
    const afterJsChange = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.notStrictEqual(afterJsChange.buildId, baseline.buildId);

    // Mutate only EXUpdates Hermes bytecode asset.
    NodeFS.writeFileSync(
      NodePath.join(appDir, "EXUpdates", "bundle.hbc"),
      Buffer.from("hermes-v2"),
    );
    const afterHermesChange = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.notStrictEqual(afterHermesChange.buildId, afterJsChange.buildId);

    // Mutate only Expo.plist.
    NodeFS.writeFileSync(
      NodePath.join(appDir, "Expo.plist"),
      "<plist><dict><key>EXUpdatesURL</key><string>https://u.expo.dev/test</string></dict></plist>",
    );
    const afterExpoPlistChange = IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
    assert.notStrictEqual(afterExpoPlistChange.buildId, afterHermesChange.buildId);

    NodeFS.writeFileSync(NodePath.join(tmpDir, "outside.jsbundle"), "external");
    NodeFS.unlinkSync(NodePath.join(appDir, "main.jsbundle"));
    NodeFS.symlinkSync("../outside.jsbundle", NodePath.join(appDir, "main.jsbundle"));
    assert.throws(() => IosVerifierPlugin.computeIosAppBuildIdentity(appDir));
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
        ...parseWdaSourceTree(
          JSON.stringify({
            value: {
              type: "XCUIElementTypeWindow",
              label: "Home",
              children: [
                { type: "XCUIElementTypeButton", label: "Archive", enabled: true, visible: true },
                {
                  type: "XCUIElementTypeStaticText",
                  label: "Legacy\nBanner",
                  enabled: true,
                  visible: true,
                },
              ],
            },
          }),
        ),
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        foregroundBundleId: "com.example.expoblank",
        appProcessAlive: true,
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
          appVersion: "1.0.0",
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
          { markId: "mark-4", note: "Button label should read 'Legacy Banner'" },
        ],
      });

      assert.strictEqual(output.observations[0]?.verdict, "fail");
      assert.include(output.observations[0]?.observed ?? "", "mark-2");
      assert.isDefined(output.markDispositions);
      assert.strictEqual(output.markDispositions?.length, 4);
      assert.strictEqual(output.markDispositions?.[3]?.status, "unchanged");
      assert.strictEqual(output.markDispositions?.[0]?.status, "unchecked");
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
      assert.strictEqual(decoded.markDispositions?.length, 4);
      assert.strictEqual(decoded.markDispositions?.[3]?.status, "unchanged");
      assert.strictEqual(decoded.markDispositions?.[0]?.status, "unchecked");
      assert.strictEqual(decoded.markDispositions?.[1]?.status, "unchanged");
      assert.strictEqual(decoded.markDispositions?.[2]?.status, "unchecked");
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect(
  "compares an iOS review mark with the screen recorded for the reviewed screenshot",
  () => {
    const button = (label: string) =>
      JSON.stringify({
        value: {
          type: "XCUIElementTypeApplication",
          label: "Home",
          rect: { x: 0, y: 0, width: 400, height: 800 },
          children: [
            {
              type: "XCUIElementTypeButton",
              label,
              isVisible: "1",
              rect: { x: 40, y: 400, width: 120, height: 80 },
            },
            {
              type: "XCUIElementTypeStaticText",
              label: "Welcome",
              isVisible: "1",
              rect: { x: 40, y: 40, width: 200, height: 40 },
            },
          ],
        },
      });
    const verifyScreen = (
      source: string,
      marks: ReadonlyArray<IosVerifierPlugin.IosAnnotationMark>,
      frames = true,
      device: Partial<IosSimulatorObservation> = {},
    ) => {
      const fakeB2 = makeFakeB2Layer();
      const parsed = parseWdaSourceTree(source);
      const { screenText: _placed, ...unplaced } = parsed;
      const fakeSim = makeFakeIosSimulatorDriver({
        simulatorUdid: "SIM-UDID-MARKS",
        inspect: (inspection) => ({
          simulatorUdid: "SIM-UDID-MARKS",
          bundleId: "com.example.expoblank",
          launchUrl: inspection.launchUrl,
          ...(frames ? parsed : unplaced),
          crashReports: [],
          consoleErrors: [],
          layoutIssues: [],
          foregroundBundleId: "com.example.expoblank",
          appProcessAlive: true,
          screenshotPng: MINIMAL_PNG_BYTES,
          assertionsExecuted: 1,
          ...device,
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
            appVersion: "1.0.0",
          })),
        ),
      );
      return Effect.gen(function* () {
        const verdictPort = yield* VerdictPort;
        const artifactStore = yield* ArtifactStorePort;
        const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
        const criterion = makeIosCriterion("crit:ios:home", "Home", "Displays 'Welcome'");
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
          ...(marks.length ? { marks } : {}),
        });
        const artifacts = fakeB2.handles.artifacts.snapshot();
        const shot = artifacts.find((art) => art.kind === "screenshot");
        const tree = artifacts.find((art) => art.kind === "accessibility_tree");
        const recorded =
          shot && tree
            ? recordedScreenText(
                (yield* artifactStore.readBytes(tree.artifactId, OWNER)).bytes,
                shot.artifactId,
              )
            : undefined;
        return { output, recorded };
      }).pipe(Effect.provide(testLayer));
    };

    return Effect.gen(function* () {
      const reviewed = yield* verifyScreen(button("Submit"), []);
      const annotatedScreen: ScreenText | undefined = reviewed.recorded;
      if (!annotatedScreen) throw new Error("The reviewed run recorded no screen text");
      const onButton = { x: 0.15, y: 0.55, width: 0.2, height: 0.05 };
      const onWelcome = { x: 0.15, y: 0.07, width: 0.2, height: 0.02 };
      const rename = (markId: string, region: typeof onButton) => ({
        markId,
        note: "Rename button to 'Archive'",
        region,
        annotatedScreen,
      });

      const renamed = yield* verifyScreen(button("Archive"), [
        rename("on-button", onButton),
        rename("elsewhere", onWelcome),
      ]);
      assert.deepStrictEqual(
        renamed.output.markDispositions?.map((mark) => mark.status),
        ["changed", "unchanged"],
      );

      const untouched = yield* verifyScreen(button("Submit"), [rename("on-button", onButton)]);
      assert.strictEqual(untouched.output.markDispositions?.[0]?.status, "unchanged");
      assert.strictEqual(untouched.output.observations[0]?.verdict, "fail");

      const unplaced = yield* verifyScreen(
        button("Archive"),
        [rename("on-button", onButton)],
        false,
      );
      assert.strictEqual(unplaced.output.markDispositions?.[0]?.status, "unchecked");
      assert.include(unplaced.output.markDispositions?.[0]?.reason ?? "", "no screen positions");

      const unread = yield* verifyScreen(button("Archive"), [
        { markId: "on-button", note: "Rename button to 'Archive'", region: onButton },
      ]);
      assert.strictEqual(unread.output.markDispositions?.[0]?.status, "unchecked");

      // A crash fails the run whatever is in front; its marks still need this app on this device.
      const elsewhere = "WebDriverAgent showed process 777, but the app is process 4321.";
      for (const [device, reason] of [
        [{ unboundScreen: elsewhere }, elsewhere],
        [{ foregroundBundleId: "com.apple.springboard" }, "The app was not shown in front"],
      ] as const) {
        const crashed = yield* verifyScreen(
          button("Archive"),
          [rename("on-button", onButton)],
          true,
          {
            crashReports: ["App.ips: EXC_CRASH"],
            ...device,
          },
        );
        assert.strictEqual(crashed.output.observations[0]?.verdict, "fail");
        assert.strictEqual(crashed.output.markDispositions?.[0]?.status, "unchecked");
        assert.include(crashed.output.markDispositions?.[0]?.reason ?? "", reason);
      }
    });
  },
);

// Copied from the hunter's repro (I1-I5); contract-shaped bridge output, not live captures.
it("never passes iOS on unread values, covered text, identifiers or another app (MB-4/5/6)", () => {
  const wda = (children: ReadonlyArray<unknown>, root = "MobileApp") =>
    JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        name: root,
        label: root,
        rect: { x: 0, y: 0, width: 390, height: 844 },
        isEnabled: true,
        children: [
          {
            type: "XCUIElementTypeWindow",
            rect: { x: 0, y: 0, width: 390, height: 844 },
            isEnabled: true,
            children,
          },
        ],
      },
    });
  const text = (label: string | null, extra: Record<string, unknown> = {}) => ({
    type: "XCUIElementTypeStaticText",
    name: label,
    label,
    rect: { x: 20, y: 300, width: 300, height: 20 },
    isEnabled: true,
    ...extra,
  });
  const observe = (
    parsed: ReturnType<typeof parseWdaSourceTree>,
    device: Partial<IosSimulatorObservation> = {},
  ): IosSimulatorObservation => ({
    simulatorUdid: "SIM-1",
    bundleId: "com.example.mobileapp",
    launchUrl: null,
    activeScreen: parsed.activeScreen,
    visibleTexts: parsed.visibleTexts,
    accessibilityTree: parsed.accessibilityTree,
    crashReports: [],
    consoleErrors: parsed.consoleErrors,
    layoutIssues: parsed.layoutIssues,
    screenshotPng: MINIMAL_PNG_BYTES,
    foregroundBundleId: "com.example.mobileapp",
    appProcessAlive: true,
    ...device,
  });
  const evaluate = (expectation: string, observation: IosSimulatorObservation) =>
    IosVerifierPlugin.evaluateIosCriterionObservation(
      makeIosCriterion("crit:ios:shapes", "Shapes", expectation),
      observation,
    );
  const saved = parseWdaSourceTree(wda([text("Saved")]));
  const offDevice = evaluate(
    "The screen displays 'Saved'.",
    observe(saved, { unboundScreen: "WebDriverAgent showed process 777." }),
  );
  assert.strictEqual(offDevice.verdict, "blocked");
  assert.strictEqual(offDevice.observedSummary, "WebDriverAgent showed process 777.");

  // I1/I2: neither WebDriverAgent nor an agent-device snapshot reads console output.
  const agentDevice = parseAxSnapshotJson(
    JSON.stringify({
      nodes: [
        {
          index: 0,
          role: "Application",
          label: "MobileApp",
          rect: { x: 0, y: 0, width: 390, height: 844 },
        },
        {
          index: 1,
          parentIndex: 0,
          role: "StaticText",
          label: "Saved",
          rect: { x: 20, y: 100, width: 100, height: 20 },
        },
      ],
    }),
  );
  for (const [name, parsed] of [
    ["I1 wda", saved],
    ["I2 agent-device", agentDevice],
  ] as const) {
    assert.isNull(parsed.consoleErrors, name);
    assert.isNull(parsed.layoutIssues, name);
    const health = evaluate(
      "The screen displays 'Saved' with zero console errors.",
      observe(parsed),
    );
    assert.strictEqual(health.verdict, "blocked", `${name}: ${health.observedSummary}`);
    assert.include(health.observedSummary, "console errors could not be read");
    const plain = evaluate("The screen displays 'Saved'.", observe(parsed));
    assert.strictEqual(plain.verdict, "pass", plain.observedSummary);
    assert.notInclude(plain.observedSummary, "0 crashes/console/layout issues");
    assert.include(
      plain.observedSummary,
      "Not read on this run, so not checked: console errors, layout issues.",
    );
  }
  const crashes = evaluate(
    "The screen displays 'Saved' with zero crashes.",
    observe(saved, { crashReports: null }),
  );
  assert.strictEqual(crashes.verdict, "blocked", crashes.observedSummary);
  const readClean = evaluate(
    "The screen displays 'Saved' with zero console errors.",
    observe(saved, { consoleErrors: [] }),
  );
  assert.strictEqual(readClean.verdict, "pass", readClean.observedSummary);

  // I3: text under a modal sheet is in the tree but covered.
  const sheet = parseWdaSourceTree(
    wda([
      {
        type: "XCUIElementTypeOther",
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [text("Order placed")],
      },
      {
        type: "XCUIElementTypeSheet",
        label: "Payment failed",
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [text("Payment failed")],
      },
    ]),
  );
  assert.strictEqual(
    evaluate("The screen displays 'Order placed'.", observe(sheet)).verdict,
    "fail",
  );
  assert.strictEqual(
    evaluate("The screen displays 'Payment failed'.", observe(sheet)).verdict,
    "pass",
  );
  // Covered or non-hittable text reported by the bridge is not displayed either.
  for (const flags of [{ isHittable: false }, { hittable: "0" }, { coveredBy: "AlertView" }]) {
    const hidden = parseWdaSourceTree(
      wda([
        text("Order placed", flags),
        text("Ready", { rect: { x: 20, y: 400, width: 100, height: 20 } }),
      ]),
    );
    assert.strictEqual(
      evaluate("The screen displays 'Order placed'.", observe(hidden)).verdict,
      "fail",
      JSON.stringify(flags),
    );
  }

  // I5: an identifier (WDA `name` with no label, an RN testID) is never displayed text.
  const testId = parseWdaSourceTree(
    wda([
      {
        type: "XCUIElementTypeOther",
        rawIdentifier: "WelcomeScreen",
        name: "WelcomeScreen",
        label: null,
        value: null,
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [text("Something went wrong")],
      },
    ]),
  );
  assert.notInclude(testId.visibleTexts, "WelcomeScreen");
  assert.strictEqual(
    testId.accessibilityTree.find((node) => node.testId === "WelcomeScreen")?.label,
    "",
  );
  assert.strictEqual(evaluate("The screen contains 'Welcome'.", observe(testId)).verdict, "fail");

  // I4: a crash at launch leaves the home screen in front, with the app's icon labelled.
  const home = parseWdaSourceTree(
    JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        name: "SpringBoard",
        label: " ",
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [
          {
            type: "XCUIElementTypeIcon",
            name: "MobileApp",
            label: "MobileApp",
            rect: { x: 20, y: 100, width: 64, height: 64 },
          },
        ],
      },
    }),
  );
  const springboard = evaluate(
    "The screen displays 'MobileApp'.",
    observe(home, { foregroundBundleId: "com.apple.springboard" }),
  );
  assert.strictEqual(springboard.verdict, "blocked", springboard.observedSummary);
  assert.include(springboard.observedSummary, "com.apple.springboard was in front");
  const exited = evaluate(
    "The screen displays 'MobileApp'.",
    observe(home, { foregroundBundleId: "com.apple.springboard", appProcessAlive: false }),
  );
  assert.strictEqual(exited.verdict, "fail");
  assert.include(exited.observedSummary, "exited after launch");
  const { foregroundBundleId: _front, ...noFront } = observe(saved);
  for (const unknown of [observe(saved, { foregroundBundleId: null }), noFront]) {
    const unread = evaluate("The screen displays 'Saved'.", unknown);
    assert.strictEqual(unread.verdict, "blocked");
    assert.include(unread.observedSummary, "Which app was in front could not be read");
  }
  const notAlive = evaluate(
    "The screen displays 'Saved'.",
    observe(saved, { appProcessAlive: null }),
  );
  assert.strictEqual(notAlive.verdict, "pass", notAlive.observedSummary);
  assert.include(notAlive.observedSummary, "whether the app was running");
});

// A bplist00 dictionary of ASCII strings, laid out as plutil writes one.
const binaryPlist = (entries: Record<string, string>) => {
  const strings = Object.entries(entries).flat();
  const objects = [
    Buffer.from([
      0xd0 | (strings.length / 2),
      ...strings.map((_, index) => index + 1).filter((ref) => ref % 2 === 1),
      ...strings.map((_, index) => index + 1).filter((ref) => ref % 2 === 0),
    ]),
    ...strings.map((text) =>
      Buffer.concat([
        Buffer.from(text.length < 15 ? [0x50 | text.length] : [0x5f, 0x10, text.length]),
        Buffer.from(text, "ascii"),
      ]),
    ),
  ];
  const offsets: Array<number> = [];
  let at = 8;
  for (const object of objects) {
    offsets.push(at);
    at += object.length;
  }
  const table = Buffer.alloc(2 * offsets.length);
  offsets.forEach((offset, index) => table.writeUInt16BE(offset, 2 * index));
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from("bplist00"), ...objects, table, trailer]);
};

it("reads the bundle id from the built .app, binary plist included, never from the preset (MB-5)", () => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-app-plist-"));
  const appDir = NodePath.join(tmpDir, "App.app");
  const identity = (plist: Buffer | string) => {
    NodeFS.writeFileSync(NodePath.join(appDir, "Info.plist"), plist);
    return IosVerifierPlugin.computeIosAppBuildIdentity(appDir);
  };
  try {
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(appDir, "App"), "binary");
    const binary = identity(
      binaryPlist({
        CFBundleIdentifier: "com.example.binaryplist",
        CFBundleExecutable: "App",
        CFBundleShortVersionString: "2.3.4",
      }),
    );
    assert.strictEqual(binary.bundleId, "com.example.binaryplist");
    assert.strictEqual(binary.appVersion, "2.3.4");
    assert.strictEqual(
      identity(
        `<plist><dict><key>CFBundleExecutable</key><string>App</string><key>CFBundleIdentifier</key><string>com.example.x&amp;y</string></dict></plist>`,
      ).bundleId,
      "com.example.x&y",
    );
    for (const [name, plist] of [
      ["no bundle id", binaryPlist({ CFBundleExecutable: "App" })],
      ["not a plist", "garbage"],
      [
        "truncated binary plist",
        binaryPlist({ CFBundleIdentifier: "com.example.cut" }).subarray(0, 20),
      ],
    ] as const) {
      assert.isNull(identity(plist).bundleId, name);
    }
    // The executable a binary plist names must be in the bundle, as for XML.
    assert.throws(() =>
      identity(binaryPlist({ CFBundleIdentifier: "com.example.a", CFBundleExecutable: "Missing" })),
    );
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// O2/O3/O7/O8 from the review lane: WDA reports no hit-test, and RN draws overlays as plain views.
it("never reads text under a later overlay or window as displayed (MB-6 residual)", () => {
  const R = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const text = (label: string, rect = R(20, 300, 300, 20)) => ({
    type: "XCUIElementTypeStaticText",
    label,
    rect,
  });
  const app = (...windows: ReadonlyArray<ReadonlyArray<unknown>>) =>
    JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        label: "MobileApp",
        rect: R(0, 0, 390, 844),
        children: windows.map((children) => ({
          type: "XCUIElementTypeWindow",
          rect: R(0, 0, 390, 844),
          children,
        })),
      },
    });
  const evaluate = (expectation: string, parsed: ReturnType<typeof parseWdaSourceTree>) =>
    IosVerifierPlugin.evaluateIosCriterionObservation(
      makeIosCriterion("crit:ios:overlay", "Overlay", expectation),
      {
        simulatorUdid: "SIM-1",
        bundleId: "com.example.mobileapp",
        launchUrl: null,
        activeScreen: parsed.activeScreen,
        visibleTexts: parsed.visibleTexts,
        accessibilityTree: parsed.accessibilityTree,
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        foregroundBundleId: "com.example.mobileapp",
        appProcessAlive: true,
      },
    );
  const order = "The screen displays 'Order placed'.";
  const overlay = {
    type: "XCUIElementTypeOther",
    rect: R(0, 0, 390, 844),
    children: [text("Payment failed", R(20, 400, 300, 20))],
  };

  for (const [name, parsed] of [
    ["O2 overlay view", parseWdaSourceTree(app([text("Order placed"), overlay]))],
    ["O3 second window", parseWdaSourceTree(app([text("Order placed")], [overlay]))],
  ] as const) {
    const result = evaluate(order, parsed);
    assert.strictEqual(result.verdict, "blocked", `${name}: ${result.observedSummary}`);
    assert.include(result.observedSummary, "under another view", name);
    assert.strictEqual(
      evaluate("The screen displays 'Payment failed'.", parsed).verdict,
      "pass",
      name,
    );
  }
  // E2: a later view the size of the screen covers even with nothing in it, once content is drawn
  // after it. E1: so does a later sheet whose top edge only cuts through the text.
  const curtain = { type: "XCUIElementTypeOther", rect: R(0, 0, 390, 844), children: [] };
  for (const later of [
    [curtain, text("Payment failed", R(20, 400, 300, 20))],
    [
      {
        type: "XCUIElementTypeOther",
        rect: R(0, 305, 390, 539),
        children: [text("Payment failed", R(20, 400, 300, 20))],
      },
    ],
  ]) {
    const result = evaluate(order, parseWdaSourceTree(app([text("Order placed"), ...later])));
    assert.strictEqual(result.verdict, "blocked", result.observedSummary);
    assert.include(result.observedSummary, "under another view");
  }
  const checkCover = (view: unknown, screenshotPng?: Uint8Array) =>
    evaluate(
      order,
      parseWdaSourceTree(app([text("Order placed", R(20, 170, 300, 80)), view]), { screenshotPng }),
    );
  for (const type of ["XCUIElementTypeActivityIndicator", "XCUIElementTypeProgressIndicator"]) {
    const spinner = { type, rect: R(170, 400, 30, 30) };
    const loading = checkCover({ ...curtain, children: [spinner] });
    assert.strictEqual(loading.verdict, "blocked");
    assert.include(loading.observedSummary, "The screen is covered by a loading view");
    for (const view of [
      spinner,
      { ...curtain, rect: R(0, 390, 390, 60), children: [spinner] },
      { ...curtain, rect: R(0, 0, 390, 60), children: [{ type, rect: R(170, 10, 30, 30) }] },
      { ...curtain, children: [{ type, rect: R(170, 900, 30, 30) }] },
    ])
      assert.strictEqual(checkCover(view).verdict, "pass");
  }
  // Only the text region is flat. The second capture differs there by one RGB step.
  const flat = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAALklEQVR4nO3NMQEAAAgDoIWwf1WNsUMoQKYkYrFYLBaLxY/iLRGLxWKxWCx+FB9mLxK34RnkogAAAABJRU5ErkJggg==",
    "base64",
  );
  const ink = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAAN0lEQVR4nO3NCREAIAgAMEJo/6gYwofj3AosRpEQi8WP4rlH3CC+RywWn4uziFgsFovFYvFH8QJazxOz9AiXZAAAAABJRU5ErkJggg==",
    "base64",
  );
  assert.strictEqual(checkCover(curtain, new Uint8Array(8)).verdict, "pass");
  assert.strictEqual(checkCover(curtain, flat).verdict, "blocked");
  assert.strictEqual(checkCover(curtain, ink).verdict, "pass");
  // Drawn last, with nothing after it, an empty full-screen view is a host that covers nothing (#51).
  const host = evaluate(order, parseWdaSourceTree(app([text("Order placed"), curtain])));
  assert.strictEqual(host.verdict, "pass", host.observedSummary);
  // A later view beside the text leaves it displayed.
  const bar = {
    type: "XCUIElementTypeOther",
    rect: R(0, 760, 390, 84),
    children: [text("Home", R(20, 780, 80, 20))],
  };
  const beside = evaluate(order, parseWdaSourceTree(app([text("Order placed"), bar])));
  assert.strictEqual(beside.verdict, "pass", beside.observedSummary);

  // O7/O8: under an alert, text with no position is never displayed either.
  const agent = (nodes: ReadonlyArray<unknown>) =>
    evaluate(order, parseAxSnapshotJson(JSON.stringify({ nodes })));
  const root = { index: 0, role: "Application", label: "MobileApp", rect: R(0, 0, 390, 844) };
  const alert = {
    index: 9,
    parentIndex: 0,
    role: "Alert",
    label: "Payment failed",
    rect: R(0, 0, 390, 844),
  };
  assert.notStrictEqual(
    agent([root, { index: 1, parentIndex: 0, role: "StaticText", label: "Order placed" }, alert])
      .verdict,
    "pass",
  );
  assert.strictEqual(
    agent([
      root,
      { index: 1, parentIndex: 0, role: "Other", rect: R(0, 0, 390, 844) },
      { index: 2, parentIndex: 1, role: "StaticText", label: "Order placed" },
      { ...alert, role: "Sheet" },
    ]).verdict,
    "fail",
  );
});

it("says which crash window was read, and never passes 'zero crashes' without liveness (H3, D2, P3)", () => {
  const observation = (extra: Partial<IosSimulatorObservation> = {}): IosSimulatorObservation => ({
    simulatorUdid: "SIM-1",
    bundleId: "com.example.mobileapp",
    launchUrl: null,
    activeScreen: "Home",
    visibleTexts: ["Saved"],
    accessibilityTree: [{ role: "StaticText", label: "Saved", visible: true, enabled: true }],
    crashReports: [],
    consoleErrors: [],
    layoutIssues: [],
    screenshotPng: MINIMAL_PNG_BYTES,
    foregroundBundleId: "com.example.mobileapp",
    appProcessAlive: true,
    ...extra,
  });
  const evaluate = (expectation: string, extra?: Partial<IosSimulatorObservation>) =>
    IosVerifierPlugin.evaluateIosCriterionObservation(
      makeIosCriterion("crit:ios:window", "Window", expectation),
      observation(extra),
    );
  const zeroCrashes = "The screen displays 'Saved' with zero crashes.";
  const unreadLiveness = evaluate(zeroCrashes, { appProcessAlive: null });
  assert.strictEqual(unreadLiveness.verdict, "blocked", unreadLiveness.observedSummary);
  assert.include(unreadLiveness.observedSummary, "whether the app was running could not be read");
  assert.strictEqual(evaluate(zeroCrashes).verdict, "pass");

  const settled = evaluate("The screen displays 'Saved'.", { crashSettleMs: 2_000 });
  assert.include(
    settled.observedSummary,
    "no crash report from launch until 2 s after the screen was read",
  );
  assert.notInclude(settled.observedSummary, "none found");
  assert.include(
    evaluate("The screen displays 'Saved'.").observedSummary,
    "no crash report from launch until the screen was read",
  );

  // Only Info.plist's own keys count, never one repeated inside a nested dictionary.
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-nested-plist-"));
  try {
    const appDir = NodePath.join(tmpDir, "App.app");
    NodeFS.mkdirSync(appDir);
    NodeFS.writeFileSync(NodePath.join(appDir, "App"), "binary");
    NodeFS.writeFileSync(
      NodePath.join(appDir, "Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>App</string><key>CFBundleIdentifier</key><string>com.other.app</string><key>Extra</key><dict><key>Inner</key><dict><key>CFBundleIdentifier</key><string>com.example.mobileapp</string></dict></dict><key>List</key><array><dict><key>CFBundleIdentifier</key><string>com.example.mobileapp</string></dict></array></dict></plist>`,
    );
    assert.strictEqual(
      IosVerifierPlugin.computeIosAppBuildIdentity(appDir).bundleId,
      "com.other.app",
    );
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it("never credits a removal on another screen, unless the review's own renames identify it (MB-7)", () => {
  const box = (text: string, y: number) => ({ text, x: 10, y, width: 200, height: 20 });
  const reviewed: ScreenText = {
    width: 400,
    height: 800,
    boxes: [box("Checkout", 40), box("Promo ends today", 100), box("Pay now", 600)],
  };
  const region = { x: 0.05, y: 0.12, width: 0.6, height: 0.04 };
  const evaluate = (
    boxes: ReadonlyArray<ReturnType<typeof box>>,
    siblings: ReadonlyArray<string> = [],
  ) =>
    evaluateReviewNote(
      'Remove "Promo ends today"',
      boxes.map((b) => b.text).join(" "),
      [],
      [],
      { region, annotated: reviewed, current: { ...reviewed, boxes } },
      siblings.map((note) => ({ note })),
    );
  const renames = ['Rename "Pay now" to "Pay securely"', 'Change "Checkout" to "Basket"'];

  assert.strictEqual(evaluate([box("Checkout", 40), box("Pay now", 600)]).status, "changed");
  assert.strictEqual(
    evaluate([box("Checkout", 40), box("Pay securely", 600)], renames).status,
    "changed",
  );
  // A label rename names no old text; it is what the reviewed screen showed under that mark.
  const relabel = (siblingRegion: { x: number; y: number; width: number; height: number }) =>
    evaluateReviewNote(
      'Remove "Promo ends today"',
      "Pay securely",
      [],
      [],
      { region, annotated: reviewed, current: { ...reviewed, boxes: [box("Pay securely", 600)] } },
      [{ note: 'Rename button to "Pay securely"', region: siblingRegion }],
    ).status;
  assert.strictEqual(relabel({ x: 0, y: 595 / 800, width: 0.6, height: 30 / 800 }), "changed");
  assert.strictEqual(relabel({ x: 0, y: 300 / 800, width: 0.6, height: 30 / 800 }), "unchecked");
  // Every other text renamed as the review asked: still the reviewed screen.
  assert.strictEqual(
    evaluate([box("Basket", 40), box("Pay securely", 600)], renames).status,
    "changed",
  );

  for (const boxes of [
    [box("Settings", 40), box("Sign out", 600)],
    [box("9:41", 5)],
    // A sibling's new label, but not where it came from.
    [box("Pay securely", 600)],
  ]) {
    const result = evaluate(boxes, ['Change "Help" to "Pay securely"']);
    assert.strictEqual(result.status, "unchecked", JSON.stringify(boxes));
    assert.strictEqual(
      result.reason,
      'Nothing else from the reviewed screen is visible, so "Promo ends today" may be missing only because another screen is showing.',
    );
  }
});

// Real WebDriverAgent trees from an iPhone 17 Pro simulator on iOS 27.0 (fixtures/).
it("judges real screens: list rows, covered text, web views and modals (E5, F2, F3, F4)", () => {
  const evaluate = (screen: string, expectation: string) => {
    const parsed = parseWdaSourceTree(
      NodeFS.readFileSync(
        NodePath.join(import.meta.dirname, "fixtures", `wda-${screen}.source.json`),
        "utf8",
      ),
    );
    return IosVerifierPlugin.evaluateIosCriterionObservation(
      makeIosCriterion(`crit:ios:${screen}`, screen, expectation),
      {
        simulatorUdid: "SIM-1",
        bundleId: "dev.example.livefixture",
        launchUrl: null,
        activeScreen: parsed.activeScreen,
        visibleTexts: parsed.visibleTexts,
        accessibilityTree: parsed.accessibilityTree,
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        foregroundBundleId: "dev.example.livefixture",
        appProcessAlive: true,
        ...(parsed.unreadSurface ? { unreadSurface: parsed.unreadSurface } : {}),
      },
    );
  };
  const expect = (
    screen: string,
    expectation: string,
    verdict: "pass" | "fail" | "blocked",
    said?: string,
  ) => {
    const result = evaluate(screen, expectation);
    assert.strictEqual(
      result.verdict,
      verdict,
      `${screen}: ${expectation}: ${result.observedSummary}`,
    );
    if (said !== undefined)
      assert.include(result.observedSummary, said, `${screen}: ${expectation}`);
  };

  // Scroll indicators no longer cover every row of a list (E5), nor read as text (F4).
  expect("home", 'Shows "Item number 3"', "pass");
  expect("home", 'Shows "Item list" and does not show "Item number 3"', "fail");
  expect("home", 'Shows "Item list" and does not show "0%"', "pass");
  expect("form", 'Shows "Item name" and does not show "Saved"', "pass");
  expect("actions", 'Shows "Status: idle"', "pass");
  // Text half under the tab bar is not checked, whichever way the criterion asks (E5).
  expect("home", 'Shows "Item number 18"', "blocked", "not checked");
  expect("home", 'Shows "Item list" and does not show "Item number 18"', "blocked", "not checked");

  // A web view's page is never judged, either way (F2).
  expect("media", 'Shows "WebView heading"', "blocked", "not checked");
  expect("media", 'Shows "Media" and does not show "WebView paragraph"', "blocked", "not checked");
  expect("media", 'Shows "Media" and does not show "Sold out"', "blocked", "web view");
  expect("media", 'Shows "Media"', "pass");
  // A page still loading lists no text yet, so a miss there is not a failure.
  expect("media", 'Shows "Loaded later"', "blocked", "web view");

  // Under a modal or transparent overlay, an absence proves nothing; its own content still reads (F3).
  expect("modal", 'Shows "Modal content"', "pass");
  expect("modal", 'Shows "Modal content" and does not show "Item list"', "blocked", "modal");
  expect("modal", 'Shows "Modal content" and does not show "Close modal"', "fail");
  expect("overlay", 'Shows "Overlay card"', "pass");
  expect(
    "overlay",
    'Shows "Overlay card" and does not show "Under the overlay"',
    "blocked",
    "modal",
  );
  expect(
    "inapp-alert",
    'Shows "Fixture alert" and does not show "Status: idle"',
    "blocked",
    "alert",
  );
});

const judgeRealTree = (
  source: string,
  expectation: string,
  context?: MobileJudgingContext,
  extra: Partial<IosSimulatorObservation> = {},
) => {
  // A driver that closed LogBox parses the screen as a React Native dev build's.
  const parsed = parseWdaSourceTree(source, {
    reactNativeDev: extra.logBoxDismissed !== undefined,
  });
  return IosVerifierPlugin.evaluateIosCriterionObservation(
    makeIosCriterion("crit:ios:real", "real", expectation),
    {
      simulatorUdid: "SIM-1",
      bundleId: "dev.example.livefixture",
      launchUrl: null,
      activeScreen: parsed.activeScreen,
      visibleTexts: parsed.visibleTexts,
      accessibilityTree: parsed.accessibilityTree,
      crashReports: [],
      consoleErrors: [],
      layoutIssues: [],
      screenshotPng: MINIMAL_PNG_BYTES,
      foregroundBundleId: "dev.example.livefixture",
      appProcessAlive: true,
      ...(parsed.unreadSurface ? { unreadSurface: parsed.unreadSurface } : {}),
      ...extra,
    },
    context,
  );
};
const realSource = (screen: string) =>
  NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "fixtures", `wda-${screen}.source.json`),
    "utf8",
  );
const expectReal = (
  source: string,
  expectation: string,
  verdict: "pass" | "fail" | "blocked",
  said?: string,
  context?: MobileJudgingContext,
) => {
  const result = judgeRealTree(source, expectation, context);
  assert.strictEqual(result.verdict, verdict, `${expectation}: ${result.observedSummary}`);
  if (said !== undefined)
    assert.include(result.observedSummary, said, `${expectation}: ${result.observedSummary}`);
  return result;
};

it("judges only the screen a criterion names, and names what was on screen (issue 3)", () => {
  const home = realSource("home");
  const screens = { home: { texts: ["Item list"] }, settings: { ids: ["settings-screen"] } };
  expectReal(home, 'The home screen shows "Item list"', "pass", undefined, { screens });
  // The marker is not on screen: whatever the text, this is not the screen the criterion means.
  expectReal(
    realSource("form"),
    'The home screen shows "Item list"',
    "blocked",
    'The home screen was not reached; the app showed: "Add an item", "Item name"',
    { screens },
  );
  expectReal(
    home,
    'The settings screen shows "Item list"',
    "blocked",
    'The settings screen was not reached; the app showed: "Item list"',
    { screens },
  );
  // With no marker for it, a named screen is confirmed only by the expected text itself.
  expectReal(home, 'The home screen shows "Item list"', "pass");
  expectReal(
    realSource("form"),
    'The home screen shows "Item list"',
    "blocked",
    'The home screen could not be confirmed, and "Item list" was not visible',
  );
  // A criterion that names no screen fails as before, and says what it judged.
  expectReal(
    home,
    'Shows "Nonexistent heading"',
    "fail",
    'expected text "Nonexistent heading" was not visible. The app showed: "Item list", "Item number 1"',
  );
});

it("never fails text that a full-screen modal or alert covers (issue 5)", () => {
  expectReal(realSource("modal"), 'Shows "Behind the modal"', "blocked", "modal");
  expectReal(realSource("overlay"), 'Shows "Under the overlay"', "blocked", "not checked");
  expectReal(realSource("inapp-alert"), 'Shows "Status: idle"', "blocked", "alert");
  // What the modal itself shows is still judged.
  expectReal(realSource("modal"), 'Shows "Modal content"', "pass");
  expectReal(realSource("modal"), 'Shows "Modal content" and does not show "Close modal"', "fail");
});

it("names an interstitial on top instead of failing the screen under it (issue 11)", () => {
  const gate = realSource("home").replaceAll('"Item list"', '"A new version is available"');
  expectReal(
    gate,
    'Shows "Item list"',
    "blocked",
    'The app showed an update prompt ("A new version is available"',
  );
});

it("does not judge the launch splash screen, and says why (issue 4)", () => {
  const splash = realSource("splash");
  expectReal(splash, 'Shows "Item list"', "blocked", "The app was still starting");
  // The driver gave up waiting: the screen it last read is not judged, however it looks.
  const late = judgeRealTree(realSource("home"), 'Shows "Item list"', undefined, {
    starting:
      'The app was still starting 10 s after launch: the screen showed only "Live Fixture".',
  });
  assert.strictEqual(late.verdict, "blocked");
  assert.include(late.observedSummary, "The app was still starting 10 s after launch");
  const unsupported = judgeRealTree(realSource("home"), "Item list is visible");
  assert.strictEqual(unsupported.verdict, "blocked");
  assert.include(unsupported.observedSummary, "is not a criterion the iOS verifier can check");
  assert.notInclude(unsupported.observedSummary, "screen content are required");
});

it("reads scroll indicators in any language as nothing a person reads (non-English simulator)", () => {
  for (const [vertical, horizontal, percent] of [
    ["Barre de défilement verticale, 3 pages", "Barre de défilement horizontale, 1 page", "0 %"],
    ["Vertikale Bildlaufleiste, 3 Seiten", "Horizontale Bildlaufleiste, 1 Seite", "0 %"],
    ["垂直スクロールバー、3ページ", "水平スクロールバー、1ページ", "0%"],
  ] as const) {
    const source = realSource("home")
      .replaceAll("Vertical scroll bar, 3 pages", vertical)
      .replaceAll("Horizontal scroll bar, 1 page", horizontal)
      .replaceAll('"0%"', JSON.stringify(percent));
    expectReal(source, 'Shows "Item number 3"', "pass", undefined);
    expectReal(source, `Shows "Item list" and does not show "${vertical}"`, "pass");
    expectReal(source, `Shows "Item list" and does not show "${percent}"`, "pass");
  }
});

// The real driver against WebDriverAgent trees with no text: the run blocks, it never fails.
it.effect("blocks a criterion whose screen came back with no text, never failing it", () =>
  Effect.gen(function* () {
    const udid = "11111111-2222-3333-4444-555555555555";
    const sources = [
      {
        value: { type: "XCUIElementTypeApplication", children: [{ type: "XCUIElementTypeOther" }] },
      },
      { value: "ok" },
    ];
    for (const source of sources) {
      const fakeB2 = makeFakeB2Layer();
      const driver = makeSimctlIosSimulatorDriver({
        axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
        crashSettleMs: 0,
        launchSettleTimeoutMs: 0,
        pollMs: 0,
        scanCrashReports: () => [],
        execCommand: async (_binary, args) =>
          args[1] === "list"
            ? {
                exitCode: 0,
                stdout: JSON.stringify({
                  devices: { "iOS-27-0": [{ udid, name: "iPhone 17 Pro", state: "Booted" }] },
                }),
                stderr: "",
              }
            : { exitCode: 0, stdout: "", stderr: "" },
        fetchHttp: async (url) =>
          url.endsWith("/wda/activeAppInfo")
            ? {
                status: 200,
                body: JSON.stringify({ value: { bundleId: "com.example.expoblank" } }),
              }
            : url.endsWith("/screenshot")
              ? {
                  status: 200,
                  body: JSON.stringify({
                    value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
                  }),
                }
              : { status: 200, body: JSON.stringify(source) },
      });
      const testLayer = IosVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(Layer.succeed(IosSimulatorDriver, driver)),
        Layer.provideMerge(layerFakeIosAccountProvider()),
        Layer.provideMerge(
          IosVerifierPlugin.layerFakeIosAppTargetInspector(() => ({
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
            appPath: "/workspace/expo-blank/ios/build/App.app",
            bundleId: "com.example.expoblank",
            binaryKind: "ios_simulator_build",
            appVersion: "1.0.0",
          })),
        ),
      );
      const observation = yield* Effect.gen(function* () {
        const verdictPort = yield* VerdictPort;
        const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
        const criterion = makeIosCriterion(
          "crit:ios:gone",
          "Banner gone",
          "The app does not display 'Error'.",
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
          preset: {
            ...PUBLIC_EXPO_PRESET,
            launchUrl: undefined,
            simulatorUdid: TrimmedNonEmptyString.make(udid),
          },
        });
        return output.observations[0];
      }).pipe(Effect.provide(testLayer));
      assert.strictEqual(observation?.verdict, "blocked", observation?.observed);
      assert.strictEqual(observation?.blockedCause, "driver_unavailable");
      assert.include(observation?.observed, "nothing on it was judged");
    }
  }),
);

// A dev build's LogBox, from the live-check fixture in a real simulator (fixtures/wda-logbox-*).
it("keeps console errors and LogBox as evidence; fails only crashes, exits and redboxes (#30)", () => {
  const notes = realSource("logbox-dismissed");
  // A logged error is evidence, never a crash.
  const closedNotice = ['notice "Fixture logged error: the price feed is unavailable"'];
  const logged = judgeRealTree(notes, 'Shows "Item notes"', undefined, {
    consoleErrors: ["Fixture logged error: the price feed is unavailable"],
    logBoxDismissed: closedNotice,
  });
  assert.strictEqual(logged.verdict, "pass", logged.observedSummary);
  assert.include(
    logged.observedSummary,
    "console errors, kept as evidence and not failures: Fixture logged error: the price feed is unavailable",
  );
  // Unless the criterion itself forbids them.
  const forbidden = judgeRealTree(
    notes,
    'The screen displays "Item notes" with zero console errors.',
    undefined,
    {
      consoleErrors: ["Fixture logged error: the price feed is unavailable"],
      logBoxDismissed: closedNotice,
    },
  );
  assert.strictEqual(forbidden.verdict, "fail", forbidden.observedSummary);
  assert.include(forbidden.observedSummary, "console errors: Fixture logged error");
  // A crash report or an exited app still fails, whatever the screen shows.
  for (const extra of [
    { crashReports: ["LiveFixture-2026-12-15.ips: EXC_CRASH (SIGABRT)"] },
    { appProcessAlive: false },
  ])
    assert.strictEqual(
      judgeRealTree(notes, 'Shows "Item notes"', undefined, extra).verdict,
      "fail",
    );

  // Empty full-screen views drawn last, such as React Native's dev overlays here, cover nothing
  // even without a sign of a dev build (#51).
  expectReal(notes, 'Shows "Item notes"', "pass");

  // A notice is not the app's text: its message neither shows nor counts as shown.
  const notice = realSource("logbox-notice");
  expectReal(notice, 'Shows "Item notes"', "pass");
  expectReal(notice, 'Shows "Item notes" and does not show "price feed"', "pass");
  expectReal(notice, 'Shows "Open debugger to view warnings."', "fail", "was not visible");
  // A panel the verifier could not close covers the app: nothing under it is judged.
  expectReal(
    realSource("logbox-console-error"),
    'Shows "Item notes"',
    "blocked",
    `React Native's LogBox panel (Console Error "Fixture logged error: the price feed is unavailable") covered the app`,
  );
  // A render error stops the app: it fails and says which error it showed.
  const redbox = expectReal(
    realSource("logbox-render-error"),
    'Shows "Item notes"',
    "fail",
    `React Native's error screen instead of its own: Render Error "Fixture render error: the item data is missing"`,
  );
  assert.notInclude(redbox.observedSummary, "Component Stack");
  // What the driver closed before reading is stated in the verdict.
  const closed = judgeRealTree(notes, 'Shows "Item notes"', undefined, {
    logBoxDismissed: closedNotice,
  });
  assert.strictEqual(closed.verdict, "pass", closed.observedSummary);
  assert.include(
    closed.observedSummary,
    `closed React Native's LogBox, which is not a crash: notice "Fixture logged error: the price feed is unavailable"`,
  );
});

it.effect("signs in with the bound account, stores none of it, and names a sign-in wall", () => {
  const R = { x: 20, y: 300, width: 300, height: 40 };
  const source = (...children: ReadonlyArray<Record<string, unknown>>) =>
    JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        name: "Expo Blank",
        label: "Expo Blank",
        rect: { x: 0, y: 0, width: 390, height: 844 },
        isEnabled: true,
        children: [
          {
            type: "XCUIElementTypeWindow",
            rect: { x: 0, y: 0, width: 390, height: 844 },
            isEnabled: true,
            children: children.map((child, index) => ({
              rect: { ...R, y: 100 + index * 60 },
              isEnabled: true,
              ...child,
            })),
          },
        ],
      },
    });
  const text = (label: string) => ({ type: "XCUIElementTypeStaticText", name: label, label });
  const username = "example-tester";
  const phrase = ["example", "phrase", "1"].join("-");
  const secureField = { type: "XCUIElementTypeSecureTextField", label: "", value: phrase };
  const verifyWith = (
    preset: Partial<IosVerifierPresetConfig>,
    secrets: Readonly<Record<string, string>>,
    screen: string,
    expectation: string,
    device: Partial<IosSimulatorObservation> = {},
  ) => {
    const fakeB2 = makeFakeB2Layer();
    const parsed = parseWdaSourceTree(screen);
    const fakeSim = makeFakeIosSimulatorDriver({
      simulatorUdid: "SIM-UDID-SIGNIN",
      inspect: (inspectInput) => ({
        simulatorUdid: "SIM-UDID-SIGNIN",
        bundleId: "com.example.expoblank",
        launchUrl: inspectInput.launchUrl,
        activeScreen: parsed.activeScreen,
        visibleTexts: parsed.visibleTexts,
        accessibilityTree: parsed.accessibilityTree,
        crashReports: [],
        consoleErrors: [],
        layoutIssues: [],
        foregroundBundleId: "com.example.expoblank",
        appProcessAlive: true,
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
        ...device,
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
          appVersion: "1.0.0",
        })),
      ),
    );
    return Effect.gen(function* () {
      const verdictPort = yield* VerdictPort;
      const artifactStore = yield* ArtifactStorePort;
      const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
      const criterion = makeIosCriterion("crit:ios:signin", "Home", expectation);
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
        preset: {
          ...PUBLIC_EXPO_PRESET,
          screens: { home: { texts: ["Item list"] } },
          ...preset,
        } as IosVerifierPresetConfig,
        secrets,
      });
      const stored: Array<string> = [JSON.stringify(output)];
      for (const artifact of fakeB2.handles.artifacts.snapshot())
        stored.push(
          new TextDecoder().decode(
            (yield* artifactStore.readBytes(artifact.artifactId, OWNER)).bytes,
          ),
        );
      const launch = fakeSim.stats().launches[0] as
        | { readonly signIn?: { readonly credentials: { readonly username: string } } }
        | undefined;
      return { observation: output.observations[0], stored: stored.join("\n"), launch };
    }).pipe(Effect.provide(testLayer));
  };
  const signInPreset = {
    login: Object.fromEntries([
      ["mode", "credentials"],
      ["usernameSecretName", "SIGN_IN_USERNAME"],
      ["passwordSecretName", "SIGN_IN_PASSWORD"],
    ]),
    signIn: {
      usernameField: { id: "sign-in-username" },
      secureField: { id: "sign-in-password" },
      submitButton: { id: "sign-in-submit" },
      signedIn: { texts: ["Signed in"] },
    },
  } as unknown as Partial<IosVerifierPresetConfig>;
  const bound = Object.fromEntries([
    ["SIGN_IN_USERNAME", username],
    ["SIGN_IN_PASSWORD", phrase],
  ]);

  return Effect.gen(function* () {
    // An app that echoes the account into its tree: none of it is stored.
    const signedIn = yield* verifyWith(
      signInPreset,
      bound,
      source(text("Signed in"), text("Item list"), text(`Hello ${username}`), secureField),
      'The home screen shows "Signed in"',
    );
    assert.strictEqual(signedIn.observation?.verdict, "pass");
    assert.strictEqual(signedIn.launch?.signIn?.credentials.username, username);
    assert.notInclude(signedIn.stored, username);
    assert.notInclude(signedIn.stored, phrase);

    const wall = yield* verifyWith(
      {},
      {},
      source(text("Sign in to Expo Blank"), secureField),
      'The home screen shows "Item list"',
    );
    assert.strictEqual(wall.observation?.verdict, "blocked");
    assert.include(wall.observation?.observed, "A sign-in screen is in the way");

    const saving = yield* verifyWith(
      { setupSteps: [{ tap: { text: "Save item" } }] } as Partial<IosVerifierPresetConfig>,
      {},
      source(text("Item list"), text("Save item")),
      'The home screen shows "Item list"',
    );
    assert.strictEqual(saving.observation?.verdict, "blocked");
    assert.include(saving.observation?.observed, '"Save item"');
    assert.include(saving.observation?.observed, "allowDataChangingTaps");

    // Setup steps the driver could not run (no WebDriverAgent) block, and the reason is kept (#74).
    const noWda =
      "Setup steps need WebDriverAgent on iOS (the preset's wdaPort), so they did not run and nothing was checked.";
    const unrun = yield* verifyWith(
      { setupSteps: [{ tap: { text: "Close modal" } }] } as Partial<IosVerifierPresetConfig>,
      {},
      source(text("Item list")),
      'The home screen shows "Item list"',
      { setupBlocked: noWda },
    );
    assert.strictEqual(unrun.observation?.verdict, "blocked");
    assert.strictEqual(unrun.observation?.blockedCause, "no_check_executed");
    assert.strictEqual(unrun.observation?.observed, noWda);
    assert.include(unrun.stored, `"observed":${JSON.stringify(noWda)}`);
  });
});

// @effect-diagnostics-next-line nodeBuiltinImport:off -- Builds temp git repos for the stale-binary cases.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 digests for Android test criteria.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Creates temp .apk fixtures to verify deterministic buildId hashing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins temp paths portably in tests.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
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
  type AndroidVerifierPresetConfig,
  type CriterionSpec,
  type IosVerifierPresetConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeB2Layer } from "../../../verification/fakes/FakeVerificationPorts.ts";
import { ArtifactStorePort } from "../../../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../../../evidence/verdicts/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import { layerFakeIosAccountProvider } from "../ios/IosAccountProvider.ts";
import { makeFakeIosSimulatorDriver } from "../ios/IosSimulatorDriver.ts";
import * as IosVerifierPlugin from "../ios/IosVerifierPlugin.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import * as AndroidEmulatorDriver from "./AndroidEmulatorDriver.ts";
import {
  layerAdbAndroidEmulatorDriver,
  makeAdbAndroidEmulatorDriver,
  makeFakeAndroidEmulatorDriver,
  type AndroidEmulatorObservation,
} from "./AndroidEmulatorDriver.ts";
import { recordedScreenText, type ScreenText } from "../VerifierAssertions.ts";
import { binaryManifest, testApk, zipArchive } from "./apkFixture.ts";
import { parseUiAutomatorDump } from "./AndroidUiDump.ts";
import * as AndroidVerifierPlugin from "./AndroidVerifierPlugin.ts";
import { ANDROID_VERIFIER_MANIFEST } from "./manifest.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:android-1");
const RUN_ID = FactoryRunId.make("run:android-1");
const STEP_ID = FactoryStepId.make("step:android-verify");
const ATTEMPT_ID = FactoryAttemptId.make("attempt:android-1");
const PROJECT_ID = ProjectId.make("proj:mobile-dual");
const INTENT_REV = FactoryIntentRevision.make(1);
const OWNER = SteeringAuthorId.make("environment-owner");
const HEAD_REV = TrimmedNonEmptyString.make("abcdef0123456789abcdef0123456789abcdef01");
const ANDROID_BUILD_ID = TrimmedNonEmptyString.make("android-apk-build:11223344556677889900aabb");
const IOS_BUILD_ID = TrimmedNonEmptyString.make("ios-sim-build:aabbccddeeff001122334455");

const ANDROID_PRESET: AndroidVerifierPresetConfig = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("expo-android-emulator"),
  platform: "android",
  buildCommand: TrimmedNonEmptyString.make("./gradlew assembleRelease"),
  packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
  appLinkSchemes: [TrimmedNonEmptyString.make("mobileapp")],
  launchUrl: TrimmedNonEmptyString.make("mobileapp://detail"),
  emulatorDriver: "agent_device",
  emulatorSerial: TrimmedNonEmptyString.make("emulator-5554"),
  resetMode: "uninstall_reinstall",
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 60_000,
};

const IOS_PRESET: IosVerifierPresetConfig = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("expo-ios-simulator"),
  platform: "ios",
  buildCommand: TrimmedNonEmptyString.make("xcodebuild -sdk iphonesimulator"),
  bundleId: TrimmedNonEmptyString.make("com.example.mobileapp"),
  appLinkSchemes: [TrimmedNonEmptyString.make("mobileapp")],
  launchUrl: TrimmedNonEmptyString.make("mobileapp://home"),
  simulatorDriver: "simctl",
  resetMode: "uninstall_reinstall",
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 60_000,
};

const makeCriterion = (
  id: string,
  platform: "ios" | "android",
  title: string,
  expectationText: string,
): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: INTENT_REV,
  platform,
  title: TrimmedNonEmptyString.make(title),
  expectationText: TrimmedNonEmptyString.make(expectationText),
  textSha256: sha256(expectationText),
  scopeStepIds: [STEP_ID],
  createdAtMs: 1_700_000_000_000,
});

describe("AndroidVerifierPlugin (E-4 Android Emulator Verifier Plugin)", () => {
  it("exposes ANDROID_VERIFIER_MANIFEST with android.emulator and evidence.write capabilities", () => {
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.name, "factory.verifier.android");
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.version, "1.1.0");
    assert.property(ANDROID_VERIFIER_MANIFEST.configSchema.properties ?? {}, "sourcePaths");
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.kind, "verifier");
    assert.deepStrictEqual(
      [...ANDROID_VERIFIER_MANIFEST.capabilities],
      ["android.emulator", "evidence.write"],
    );
    assert.deepStrictEqual([...ANDROID_VERIFIER_MANIFEST.secretNames], []);
  });

  it("reads the package from the built APK's manifest and never from the preset (MB-5)", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-apk-digest-"));
    const apkPath = NodePath.join(tmpDir, "app-release.apk");
    const identity = (bytes: Buffer) => {
      NodeFS.writeFileSync(apkPath, bytes);
      return AndroidVerifierPlugin.computeAndroidApkBuildIdentity(apkPath);
    };
    try {
      const first = identity(testApk("com.example.mobileapp"));
      assert.deepStrictEqual(first, identity(testApk("com.example.mobileapp")));
      assert.match(first.buildId, /^android-apk-build:[a-f0-9]{24}$/);
      assert.strictEqual(first.packageName, "com.example.mobileapp");
      assert.notStrictEqual(
        identity(testApk("com.example.mobileapp", "v2")).buildId,
        first.buildId,
      );

      assert.strictEqual(identity(testApk("com.attacker.other")).packageName, "com.attacker.other");
      const manifest = (data: Buffer, deflate = true) =>
        identity(zipArchive([{ name: "AndroidManifest.xml", data }], deflate)).packageName;
      assert.strictEqual(
        manifest(binaryManifest("com.example.utf16", { utf8: false }), false),
        "com.example.utf16",
      );
      for (const [name, packageName] of [
        ["not a zip", identity(Buffer.from("apk-bytes-v1")).packageName],
        [
          "no manifest",
          identity(zipArchive([{ name: "classes.dex", data: Buffer.from("x") }])).packageName,
        ],
        ["text manifest", manifest(Buffer.from('<manifest package="com.example.mobileapp"/>'))],
        ["no package attribute", manifest(binaryManifest(null))],
        [
          "first tag is not <manifest>",
          manifest(binaryManifest("com.example.mobileapp", { element: "application" })),
        ],
        ["not a package name", manifest(binaryManifest("../evil"))],
      ] as const) {
        assert.isNull(packageName, name);
      }
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.effect(
    "executes Android-only hardware Back navigation, binds 8-field platform='android' artifacts, and proves iOS verdicts NEVER satisfy Android criteria",
    () => {
      const fakeB2 = makeFakeB2Layer();
      const fakeIosSim = makeFakeIosSimulatorDriver({
        simulatorUdid: "SIM-UDID-IOS-1",
        inspect: () => ({
          simulatorUdid: "SIM-UDID-IOS-1",
          bundleId: "com.example.mobileapp",
          launchUrl: "mobileapp://home",
          activeScreen: "Home",
          visibleTexts: ["Home Feed"],
          accessibilityTree: [
            { role: "staticText", label: "Home Feed", enabled: true, visible: true },
          ],
          crashReports: [],
          consoleErrors: [],
          layoutIssues: [],
          foregroundBundleId: "com.example.mobileapp",
          appProcessAlive: true,
          screenshotPng: MINIMAL_PNG_BYTES,
          assertionsExecuted: 1,
        }),
      });
      const fakeAndroidEmu = makeFakeAndroidEmulatorDriver({
        emulatorSerial: "emulator-5554",
        driverKind: "agent_device",
        initialActivityStack: [
          "com.example.mobileapp/.DetailActivity",
          "com.example.mobileapp/.MainActivity",
        ],
      });

      const iosLayer = IosVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(fakeIosSim.layer),
        Layer.provideMerge(layerFakeIosAccountProvider()),
        Layer.provideMerge(
          IosVerifierPlugin.layerFakeIosAppTargetInspector(() => ({
            headRevision: HEAD_REV,
            buildId: IOS_BUILD_ID,
            appPath: "/workspace/mobile/ios/build/App.app",
            bundleId: "com.example.mobileapp",
            binaryKind: "ios_simulator_build",
            appVersion: "1.0.0",
          })),
        ),
      );

      const androidLayer = AndroidVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(fakeAndroidEmu.layer),
        Layer.provideMerge(
          AndroidVerifierPlugin.layerFakeAndroidApkTargetInspector(() => ({
            headRevision: HEAD_REV,
            buildId: ANDROID_BUILD_ID,
            apkPath: "/workspace/mobile/android/app/build/outputs/apk/release/app-release.apk",
            packageName: "com.example.mobileapp",
            binaryKind: "android_emulator_apk",
            platform: "android",
          })),
        ),
      );

      const combinedLayer = Layer.mergeAll(iosLayer, androidLayer);

      return Effect.gen(function* () {
        const verdictPort = yield* VerdictPort;
        const artifactStore = yield* ArtifactStorePort;
        const iosPlugin = yield* IosVerifierPlugin.IosVerifierPlugin;
        const androidPlugin = yield* AndroidVerifierPlugin.AndroidVerifierPlugin;

        const iosCriterion = makeCriterion(
          "crit:ios:home",
          "ios",
          "iOS home screen renders",
          "iOS screen displays 'Home Feed'.",
        );
        const androidBackCriterion = makeCriterion(
          "crit:android:back",
          "android",
          "Android hardware Back navigation pops DetailActivity",
          "Android hardware back navigation pops DetailActivity and shows 'Home Feed' on 'MainActivity'.",
        );

        yield* verdictPort.freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: INTENT_REV,
          criteria: [iosCriterion, androidBackCriterion],
        });

        // 1. Run iOS verifier first (passing BOTH criteria in input to prove it only evaluates ios).
        const iosOutput = yield* iosPlugin.verify({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_ID,
          attemptId: ATTEMPT_ID,
          projectId: PROJECT_ID,
          intentRevision: INTENT_REV,
          headRevision: HEAD_REV,
          buildId: IOS_BUILD_ID,
          repoPath: TrimmedNonEmptyString.make("/workspace/mobile"),
          viewers: [OWNER],
          criteria: [iosCriterion, androidBackCriterion],
          preset: IOS_PRESET,
        });
        assert.strictEqual(iosOutput.observations.length, 1);
        assert.strictEqual(iosOutput.observations[0]?.criterionId, iosCriterion.criterionId);
        assert.strictEqual(iosOutput.observations[0]?.verdict, "pass");

        // CRITICAL E-4 INVARIANT: iOS verdict MUST NEVER satisfy the Android criterion!
        const afterIosOnly = yield* verdictPort.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
        });
        assert.strictEqual(afterIosOnly.acceptance.accepted, false);

        // 2. Now run Android verifier plugin to execute hardware Back navigation & bind Android evidence.
        const androidOutput = yield* androidPlugin.verify({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_ID,
          attemptId: ATTEMPT_ID,
          projectId: PROJECT_ID,
          intentRevision: INTENT_REV,
          headRevision: HEAD_REV,
          buildId: ANDROID_BUILD_ID,
          repoPath: TrimmedNonEmptyString.make("/workspace/mobile"),
          viewers: [OWNER],
          criteria: [iosCriterion, androidBackCriterion],
          preset: ANDROID_PRESET,
        });
        assert.strictEqual(androidOutput.pluginName, "factory.verifier.android");
        assert.strictEqual(androidOutput.platform, "android");
        assert.strictEqual(androidOutput.templateRef, B2_TEMPLATE_REFS.verifier);
        assert.strictEqual(androidOutput.observations.length, 1);
        assert.strictEqual(
          androidOutput.observations[0]?.criterionId,
          androidBackCriterion.criterionId,
        );
        assert.strictEqual(androidOutput.observations[0]?.verdict, "pass");
        assert.strictEqual(androidOutput.observations[0]?.artifactIds.length, 3);

        // Verify hardware Back navigation was actually executed and popped DetailActivity -> MainActivity.
        const emuStats = fakeAndroidEmu.stats();
        assert.strictEqual(emuStats.backNavigations.length, 1);
        assert.strictEqual(emuStats.backNavigations[0]?.mode, "hardware_key");
        assert.strictEqual(emuStats.backNavigations[0]?.poppedActivity, true);
        assert.strictEqual(
          emuStats.backNavigations[0]?.toActivity,
          "com.example.mobileapp/.MainActivity",
        );
        assert.strictEqual(emuStats.closedSessions, 1);

        // Inspect bound Android UI hierarchy artifact to confirm full 8-field binding & platform="android".
        const androidArtifactIds = androidOutput.observations[0]?.artifactIds ?? [];
        const allArtifacts = fakeB2.handles.artifacts.snapshot();
        const hierarchyArt = allArtifacts.find(
          (a) => androidArtifactIds.includes(a.artifactId) && a.kind === "accessibility_tree",
        );
        assert.isDefined(hierarchyArt);
        assert.strictEqual(hierarchyArt?.binding.buildId, ANDROID_BUILD_ID);
        assert.strictEqual(hierarchyArt?.binding.headRevision, HEAD_REV);
        const readHierarchy = yield* artifactStore.readBytes(hierarchyArt!.artifactId, OWNER);
        const decoded = JSON.parse(new TextDecoder().decode(readHierarchy.bytes)) as {
          readonly platform: string;
          readonly assertionsExecuted: number;
          readonly binaryKind: string;
          readonly backNavigation: {
            readonly poppedActivity: boolean;
            readonly mode: string;
          } | null;
        };
        assert.strictEqual(decoded.assertionsExecuted, 2);
        assert.strictEqual(decoded.platform, "android");
        assert.strictEqual(decoded.binaryKind, "android_emulator_apk");
        assert.strictEqual(decoded.backNavigation?.poppedActivity, true);
        assert.strictEqual(decoded.backNavigation?.mode, "hardware_key");

        // Now both iOS and Android criteria are satisfied -> run is accepted.
        const afterBoth = yield* verdictPort.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
        });
        assert.strictEqual(afterBoth.acceptance.accepted, true);
      }).pipe(Effect.provide(combinedLayer));
    },
  );

  it.effect(
    "blocks on head mismatch, APK buildId mismatch, invalid scheme, boot failure, or 0 assertions, and fails when Back navigation does not pop activity",
    () => {
      const runScenario = (opts: {
        readonly headRevision?: string;
        readonly buildId?: string;
        readonly launchUrl?: string;
        readonly failBootWith?: string;
        readonly initialActivityStack?: ReadonlyArray<string>;
        readonly assertionsExecuted?: number;
        readonly expectationText?: string;
        readonly observedPackage?: string;
        readonly targetPackage?: string;
        readonly sessionDevice?: string;
        readonly sessionDriver?: "adb" | "agent_device";
        readonly observedDevice?: string;
        readonly screenshotPng?: Uint8Array;
        readonly observedLaunch?: string;
        readonly emptyHierarchy?: boolean;
      }) => {
        const fakeB2 = makeFakeB2Layer();
        const fakeEmu = makeFakeAndroidEmulatorDriver({
          emulatorSerial: opts.sessionDevice ?? "emulator-5554",
          driverKind: opts.sessionDriver ?? "agent_device",
          ...(opts.failBootWith !== undefined ? { failBootWith: opts.failBootWith } : {}),
          ...(opts.initialActivityStack !== undefined
            ? { initialActivityStack: opts.initialActivityStack }
            : {}),
          ...(opts.assertionsExecuted !== undefined
            ? {
                inspect: (inspectInput, { backNavigation }) => ({
                  emulatorSerial: opts.observedDevice ?? opts.sessionDevice ?? "emulator-5554",
                  driverKind: opts.sessionDriver ?? "agent_device",
                  packageName: opts.observedPackage ?? inspectInput.packageName,
                  launchUrl: opts.observedLaunch ?? inspectInput.launchUrl,
                  resumedActivity: "com.example.mobileapp/.MainActivity",
                  activityStack: ["com.example.mobileapp/.MainActivity"],
                  focus: {
                    before: "com.example.mobileapp/.MainActivity",
                    after: "com.example.mobileapp/.MainActivity",
                  },
                  visibleTexts: ["Home Feed"],
                  uiHierarchy: opts.emptyHierarchy
                    ? []
                    : [
                        {
                          className: "android.widget.TextView",
                          text: "Home Feed",
                          visible: true,
                          enabled: true,
                          clickable: false,
                        },
                      ],
                  backNavigation,
                  crashReports: [],
                  logcatErrors: [],
                  layoutIssues: [],
                  screenshotPng: opts.screenshotPng ?? MINIMAL_PNG_BYTES,
                  ...(opts.assertionsExecuted !== undefined
                    ? { assertionsExecuted: opts.assertionsExecuted }
                    : {}),
                }),
              }
            : {}),
        });
        const testLayer = AndroidVerifierPlugin.layer.pipe(
          Layer.provideMerge(fakeB2.layer),
          Layer.provideMerge(fakeEmu.layer),
          Layer.provideMerge(
            AndroidVerifierPlugin.layerFakeAndroidApkTargetInspector(() => ({
              headRevision: opts.headRevision ?? HEAD_REV,
              buildId: opts.buildId ?? ANDROID_BUILD_ID,
              apkPath: "/workspace/mobile/android/app-release.apk",
              packageName: opts.targetPackage ?? "com.example.mobileapp",
              binaryKind: "android_emulator_apk",
              platform: "android",
            })),
          ),
        );
        return Effect.gen(function* () {
          const verdictPort = yield* VerdictPort;
          const plugin = yield* AndroidVerifierPlugin.AndroidVerifierPlugin;
          const criterion = makeCriterion(
            "crit:android:check",
            "android",
            "Android check",
            opts.expectationText ?? "Gesture back navigation pops detail and displays 'Home Feed'.",
          );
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
            buildId: ANDROID_BUILD_ID,
            repoPath: TrimmedNonEmptyString.make("/workspace/mobile"),
            viewers: [OWNER],
            criteria: [criterion],
            preset: {
              ...ANDROID_PRESET,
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

        const badBuild = yield* runScenario({ buildId: "android-apk-build:stale000000000000000" });
        assert.strictEqual(badBuild.observations[0]?.verdict, "blocked");
        assert.strictEqual(badBuild.observations[0]?.blockedCause, "build_mismatch");

        const badScheme = yield* runScenario({ launchUrl: "unlisted://open" });
        assert.strictEqual(badScheme.observations[0]?.verdict, "blocked");
        assert.strictEqual(badScheme.observations[0]?.blockedCause, "driver_unavailable");

        const bootFail = yield* runScenario({ failBootWith: "No Android AVD booted" });
        assert.strictEqual(bootFail.observations[0]?.verdict, "blocked");
        assert.strictEqual(bootFail.observations[0]?.blockedCause, "driver_unavailable");

        for (const assertionsExecuted of [0, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          const invalid = yield* runScenario({
            assertionsExecuted,
            expectationText: 'Displays "Home Feed"',
          });
          assert.strictEqual(
            invalid.observations[0]?.verdict,
            "blocked",
            String(assertionsExecuted),
          );
          assert.strictEqual(invalid.observations[0]?.blockedCause, "no_check_executed");
        }
        const textOnly = yield* runScenario({
          assertionsExecuted: 1,
          emptyHierarchy: true,
          expectationText: 'Displays "Home Feed" and does not show "Error"',
        });
        assert.strictEqual(textOnly.observations[0]?.verdict, "blocked");
        assert.isFalse(textOnly.observations[0]?.executed);
        const checked = { assertionsExecuted: 1, expectationText: 'Displays "Home Feed"' };
        assert.strictEqual((yield* runScenario(checked)).observations[0]?.verdict, "pass");
        const partial = yield* runScenario({
          ...checked,
          screenshotPng: MINIMAL_PNG_BYTES.slice(0, -12),
        });
        assert.strictEqual(partial.observations[0]?.blockedCause, "missing_artifact");
        assert.deepStrictEqual(partial.observations[0]?.artifactIds, []);
        for (const changed of [
          { observedPackage: "com.example.other" },
          { targetPackage: "com.example.other" },
          { sessionDevice: "emulator-5556" },
          { sessionDriver: "adb" as const },
          { observedDevice: "emulator-5556" },
          { observedLaunch: "mobileapp://other" },
        ]) {
          const wrongApp = (yield* runScenario({ ...checked, ...changed })).observations[0];
          assert.strictEqual(wrongApp?.verdict, "blocked");
          assert.strictEqual(wrongApp?.blockedCause, "build_mismatch");
          assert.deepStrictEqual(wrongApp?.artifactIds, []);
        }

        // Single activity on stack -> gesture back cannot pop -> criterion MUST fail!
        const stuckBack = yield* runScenario({
          initialActivityStack: ["com.example.mobileapp/.DetailActivity"],
        });
        assert.strictEqual(stuckBack.observations[0]?.verdict, "fail");
        assert.include(stuckBack.observations[0]?.observed ?? "", "did not pop activity");

        const blank = {
          emulatorSerial: "emulator-5554",
          driverKind: "adb" as const,
          packageName: "com.example.mobileapp",
          launchUrl: null,
          resumedActivity: "Home",
          activityStack: ["Home"],
          focus: {
            before: "com.example.mobileapp/.MainActivity",
            after: "com.example.mobileapp/.MainActivity",
          },
          visibleTexts: [],
          uiHierarchy: [],
          backNavigation: null,
          crashReports: [],
          logcatErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES,
          assertionsExecuted: 1,
        };
        for (const expected of [
          "Cart survives an app restart",
          'Does not show "Missing"',
          'Displays "Home"',
          'After tapping Save, the page shows "Saved"',
        ]) {
          const checked = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
            makeCriterion("crit:android:empty", "android", "Cart", expected),
            blank,
          );
          assert.strictEqual(checked.verdict, "blocked");
          assert.isFalse(checked.executed);
        }

        const splitError = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
          makeCriterion(
            "crit:android:split",
            "android",
            "Checkout",
            'Displays "Checkout" and does not show "Payment failed"',
          ),
          {
            ...blank,
            uiHierarchy: ["Checkout", "Payment", "failed"].map((text) => ({
              className: "android.widget.TextView",
              text,
              visible: true,
              enabled: true,
              clickable: false,
            })),
          },
        );
        assert.strictEqual(splitError.verdict, "fail");
        // A blank forbidden text would skip the absence check and pass on the label alone.
        const blankForbidden = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
          makeCriterion(
            "crit:android:blank-absent",
            "android",
            "Checkout",
            'Displays "Checkout" and does not show "   "',
          ),
          {
            ...blank,
            uiHierarchy: [
              {
                className: "android.widget.TextView",
                text: "Checkout",
                visible: true,
                enabled: true,
                clickable: false,
              },
            ],
          },
        );
        assert.strictEqual(blankForbidden.verdict, "blocked");
        assert.isFalse(blankForbidden.executed);

        // Ensure Wave 2 live layers and direct helpers remain exported and verified.
        assert.isDefined(layerAdbAndroidEmulatorDriver);
        assert.isDefined(makeAdbAndroidEmulatorDriver());
        assert.isDefined(AndroidVerifierPlugin.layerLiveAndroidApkTargetInspector);

        const directCriterion = makeCriterion(
          "crit:android:direct",
          "android",
          "Android gesture back",
          "Gesture back navigation returns to 'MainActivity'.",
        );
        const backReq =
          AndroidVerifierPlugin.detectAndroidBackNavigationRequirement(directCriterion);
        assert.isTrue(backReq.required);
        assert.strictEqual(backReq.mode, "gesture");

        const back = {
          mode: "gesture" as const,
          fromActivity: "com.example.mobileapp/.DetailActivity",
          toActivity: "com.example.mobileapp/.MainActivity",
          stackDepthBefore: 2,
          stackDepthAfter: 1,
          poppedActivity: true,
        };
        const atHome = {
          ...blank,
          resumedActivity: back.toActivity,
          activityStack: [back.toActivity],
          visibleTexts: ["Home Feed"],
          backNavigation: back,
        };
        const directEval = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
          directCriterion,
          atHome,
        );
        assert.strictEqual(directEval.verdict, "blocked");
        assert.isFalse(directEval.executed);
        const checkBack = (observed: AndroidEmulatorObservation, criterion = directCriterion) =>
          AndroidVerifierPlugin.evaluateAndroidCriterionObservation(criterion, {
            ...observed,
            uiHierarchy: [
              {
                className: "android.widget.TextView",
                text: "Home Feed",
                visible: true,
                enabled: true,
                clickable: false,
              },
            ],
          });
        assert.strictEqual(checkBack(atHome).verdict, "pass");
        for (const expectation of [
          "Gesture back navigation pops DetailActivity and shows '   ' on 'MainActivity'.",
          "Gesture back navigation pops DetailActivity and shows 'Home Feed' on '   '.",
        ]) {
          const invalid = makeCriterion("crit:android:blank", "android", "Back", expectation);
          const result = checkBack(atHome, invalid);
          assert.strictEqual(result.verdict, "blocked", expectation);
          assert.isFalse(result.executed);
        }
        const other = "com.example.other/.MainActivity";
        const foreign = checkBack({
          ...atHome,
          resumedActivity: other,
          activityStack: [other],
          backNavigation: { ...back, toActivity: other },
        });
        assert.strictEqual(foreign.verdict, "blocked");
        assert.isFalse(foreign.executed);
        assert.strictEqual(
          checkBack({
            ...atHome,
            backNavigation: { ...back, fromActivity: "com.example.other/.DetailActivity" },
          }).verdict,
          "blocked",
        );
        const foreignLabel = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
          makeCriterion("crit:android:foreign", "android", "Home", 'Displays "Home Feed"'),
          {
            ...blank,
            resumedActivity: other,
            activityStack: [other],
            uiHierarchy: [
              {
                className: "android.widget.TextView",
                text: "Home Feed",
                visible: true,
                enabled: true,
                clickable: false,
              },
            ],
          },
        );
        assert.strictEqual(foreignLabel.verdict, "blocked");
        for (const conflict of [
          { backNavigation: null },
          { backNavigation: { ...back, mode: "hardware_key" as const } },
          { backNavigation: { ...back, stackDepthBefore: 0 } },
          { backNavigation: { ...back, stackDepthAfter: 0 } },
          { backNavigation: { ...back, fromActivity: back.toActivity, stackDepthBefore: 1 } },
          { activityStack: [back.fromActivity] },
        ]) {
          assert.strictEqual(checkBack({ ...atHome, ...conflict }).verdict, "blocked");
        }
      });
    },
  );

  // Stands in for `adb` with recorded-shape output; no emulator runs. Unlisted commands print nothing.
  const fakeAdb = (
    outputs: Readonly<Record<string, string>>,
    device: Partial<AndroidVerifierPresetConfig> = {},
  ) =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-adb-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      NodeFS.writeFileSync(NodePath.join(dir, "screen.png"), MINIMAL_PNG_BYTES);
      // The app holds focus unless a case says otherwise; matched before the broader "dumpsys".
      const focused = `  mCurrentFocus=Window{1a2b3c u0 ${ANDROID_PRESET.packageName}/.MainActivity}\n`;
      const withFocus = { "'window'": focused, ...outputs };
      const cases = Object.entries(withFocus).map(([pattern, output], index) => {
        NodeFS.writeFileSync(NodePath.join(dir, `out${index}`), output);
        return `  *"${pattern}"*) cat '${dir}/out${index}' ;;\n`;
      });
      const adb = NodePath.join(dir, "adb");
      NodeFS.writeFileSync(
        adb,
        `#!/bin/sh\necho "$*" >> '${dir}/calls'\ncase "$*" in\n  *screencap*) cat '${dir}/screen.png' ;;\n${cases.join("")}esac\n`,
        { mode: 0o755 },
      );
      const session = yield* makeAdbAndroidEmulatorDriver().openSession({
        preset: {
          ...ANDROID_PRESET,
          launchUrl: undefined,
          emulatorDriver: "adb",
          toolPaths: { adb: TrimmedNonEmptyString.make(adb) },
          ...device,
        } as AndroidVerifierPresetConfig,
        timeoutMs: 5_000,
      });
      const calls = () => NodeFS.readFileSync(NodePath.join(dir, "calls"), "utf8");
      return { session, calls };
    });
  const homeLabel = makeCriterion("crit:android:home", "android", "Home", 'Displays "Home Feed"');
  const inspectFor = (criterion: CriterionSpec, requiresBackNavigationCheck = false) => ({
    criterion,
    packageName: ANDROID_PRESET.packageName,
    launchUrl: null,
    login: { mode: "none" as const },
    requiresBackNavigationCheck,
    backNavigationMode: "hardware_key" as const,
  });
  const homeFeedDump =
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">` +
    `<node index="0" text="Home Feed" resource-id="" class="android.widget.TextView" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" bounds="[0,0][1,1]" /></hierarchy>`;

  // MB-9: no default device, and an AVD name that must match before anything is cleared.
  it.live("refuses a device the preset does not name, or another AVD on its serial (MB-9)", () =>
    Effect.gen(function* () {
      const noDevice = yield* Effect.flip(
        fakeAdb({}, { emulatorSerial: undefined, deviceId: undefined }),
      );
      assert.include(noDevice.message, "No device configured");
      for (const [avdOutput, message] of [
        ["Pixel_Other\nOK\n", "emulator-5554 is Pixel_Other, not the preset's Pixel_8"],
        ["", "The name of emulator-5554 could not be read"],
      ] as const) {
        const wrong = yield* Effect.flip(
          fakeAdb(
            { "emu avd name": avdOutput },
            {
              emulatorSerial: TrimmedNonEmptyString.make("emulator-5554"),
              emulatorAvdName: TrimmedNonEmptyString.make("Pixel_8"),
            },
          ),
        );
        assert.include(wrong.message, message);
        assert.include(wrong.message, "nothing was uninstalled or cleared");
      }
      const matching = yield* fakeAdb(
        { "emu avd name": "Pixel_8\nOK\n" },
        {
          emulatorSerial: TrimmedNonEmptyString.make("emulator-5554"),
          emulatorAvdName: TrimmedNonEmptyString.make("Pixel_8"),
        },
      );
      assert.include(matching.calls(), "-s emulator-5554 emu avd name");
      assert.notInclude(matching.calls(), "uninstall");
    }).pipe(Effect.scoped),
  );

  it.live("never reads an unread crash log, logcat or activity stack as clean", () =>
    Effect.gen(function* () {
      const { session } = yield* fakeAdb({});
      const backCriterion = makeCriterion(
        "crit:android:unread-back",
        "android",
        "Back",
        "Hardware back navigation returns to 'MainActivity'.",
      );

      const plain = yield* session.inspect(inspectFor(homeLabel));
      assert.strictEqual(plain.resumedActivity, "");
      assert.isNull(plain.crashReports);
      assert.isNull(plain.logcatErrors);
      assert.isNull(plain.layoutIssues);
      assert.isNull(plain.appProcessAlive);

      const backed = yield* session.inspect(inspectFor(backCriterion, true));
      assert.strictEqual(backed.backNavigation?.fromActivity, "");
      assert.strictEqual(backed.backNavigation?.toActivity, "");
      const backVerdict = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
        backCriterion,
        backed,
      );
      assert.strictEqual(backVerdict.verdict, "blocked");
      assert.include(backVerdict.observedSummary, "activity stack could not be read");

      const shown = {
        ...plain,
        uiHierarchy: [
          {
            className: "android.widget.TextView",
            text: "Home Feed",
            visible: true,
            enabled: true,
            clickable: false,
          },
        ],
      };
      const unknownFront = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
        homeLabel,
        shown,
      );
      assert.strictEqual(unknownFront.verdict, "blocked");
      assert.include(unknownFront.observedSummary, "Which app was in front could not be read");

      const inFront = { ...shown, resumedActivity: "com.example.mobileapp/.MainActivity" };
      const passed = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, inFront);
      assert.strictEqual(passed.verdict, "pass");
      assert.include(
        passed.observedSummary,
        "Not read on this run, so not checked: crash reports, logcat errors, layout issues, whether the app was running.",
      );
      const crashed = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, {
        ...inFront,
        crashReports: ["FATAL EXCEPTION: main"],
        logcatErrors: [],
      });
      assert.strictEqual(crashed.verdict, "fail");
      assert.include(crashed.observedSummary, "crash reports: FATAL EXCEPTION: main");
      assert.include(
        AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, {
          ...inFront,
          crashReports: [],
          logcatErrors: [],
          layoutIssues: [],
          appProcessAlive: true,
        }).observedSummary,
        "observed activity and UI checks).",
      );
    }).pipe(Effect.scoped),
  );

  it.live("reads a crash at launch from the device instead of passing on the screen", () =>
    Effect.gen(function* () {
      const otherCrash =
        "12-13 01:20:01.000  5555  5555 E AndroidRuntime: FATAL EXCEPTION: main\n" +
        "12-13 01:20:01.000  5555  5555 E AndroidRuntime: Process: com.example.mobileapp.debug, PID: 5555\n";
      const resumed = (activity: string) =>
        `  mResumedActivity: ActivityRecord{1a2b3c u0 ${activity} t12}\n`;

      const healthy = yield* fakeAdb({
        "'date'": "1765588800\n",
        "'ps'": "  PID NAME\n    1 init\n 4321 com.example.mobileapp\n",
        "'crash'": `--------- beginning of crash\n${otherCrash}`,
        "'*:E'": "",
        dumpsys: resumed("com.example.mobileapp/.MainActivity"),
        uiautomator: homeFeedDump,
      });
      yield* healthy.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      const fine = yield* healthy.session.inspect(inspectFor(homeLabel));
      assert.deepStrictEqual(
        [fine.appProcessAlive, fine.crashReports, fine.logcatErrors],
        [true, [], []],
      );
      assert.include(healthy.calls(), "'logcat' '-d' '-b' 'crash' '-T' '1765588800.000'");
      assert.include(healthy.calls(), "'--pid=4321' '*:E'");
      const verdict = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, fine);
      assert.strictEqual(verdict.verdict, "pass", verdict.observedSummary);
      assert.include(
        verdict.observedSummary,
        "Not read on this run, so not checked: layout issues.",
      );

      const overlaid = yield* fakeAdb({
        "'date'": "1765588800\n",
        "'ps'": "  PID NAME\n 4321 com.example.mobileapp\n",
        "'crash'": "",
        "'*:E'": "",
        dumpsys: resumed("com.example.mobileapp/.MainActivity"),
        uiautomator: homeFeedDump.replace("com.example.mobileapp", "com.android.systemui"),
      });
      yield* overlaid.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      const systemText = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
        homeLabel,
        yield* overlaid.session.inspect(inspectFor(homeLabel)),
      );
      assert.notStrictEqual(systemText.verdict, "pass", systemText.observedSummary);

      const crashing = yield* fakeAdb({
        "'date'": "1765588800\n",
        "'ps'": "  PID NAME\n    1 init\n",
        "'crash'":
          "--------- beginning of crash\n" +
          "12-13 01:20:00.123  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main\n" +
          "12-13 01:20:00.123  4321  4321 E AndroidRuntime: Process: com.example.mobileapp, PID: 4321\n" +
          "12-13 01:20:00.123  4321  4321 E AndroidRuntime: java.lang.IllegalStateException: boom\n" +
          otherCrash,
        dumpsys: resumed("com.google.android.apps.nexuslauncher/.NexusLauncherActivity"),
        uiautomator: homeFeedDump,
      });
      yield* crashing.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      const down = yield* crashing.session.inspect(inspectFor(homeLabel));
      assert.isFalse(down.appProcessAlive);
      assert.strictEqual(down.crashReports?.length, 1);
      assert.include(down.crashReports?.[0] ?? "", "IllegalStateException: boom");
      assert.isNull(down.logcatErrors);
      const failed = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, down);
      assert.strictEqual(failed.verdict, "fail");
      assert.include(failed.observedSummary, "IllegalStateException: boom");
      assert.include(failed.observedSummary, "process was not running");

      // A native crash in the crash buffer names the app between >>> <<<.
      assert.strictEqual(
        AndroidEmulatorDriver.parseCrashBuffer(
          "F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***\n" +
            "F DEBUG   : pid: 4321, tid: 4321, name: mobileapp  >>> com.example.mobileapp <<<\n",
          "com.example.mobileapp",
        ).length,
        1,
      );
      assert.strictEqual(AndroidEmulatorDriver.parseAppPid("", "com.example.mobileapp"), null);
    }).pipe(Effect.scoped),
  );

  // Contract-shaped `uiautomator dump` fixtures, not a live emulator capture: a device session
  // should replay a real dump before these checks are trusted beyond fixtures.
  it.effect(
    "compares an Android review mark with the screen recorded for the reviewed screenshot",
    () => {
      const dump = (label: string) =>
        `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">` +
        `<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">` +
        `<node index="0" text="Welcome" resource-id="" class="android.widget.TextView" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" bounds="[100,100][600,200]" />` +
        `<node index="1" text="" resource-id="" class="android.widget.Button" package="com.example.mobileapp" content-desc="" clickable="true" enabled="true" bounds="[100,1300][500,1420]">` +
        `<node index="0" text="${label}" resource-id="" class="android.view.View" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" bounds="[140,1320][460,1400]" />` +
        `</node></node></hierarchy>`;
      const verifyScreen = (
        label: string,
        marks: ReadonlyArray<AndroidVerifierPlugin.AndroidAnnotationMark>,
        frames = true,
      ) => {
        const fakeB2 = makeFakeB2Layer();
        const parsed = parseUiAutomatorDump(
          dump(label),
          frames ? { width: 1080, height: 2400 } : undefined,
        );
        const fakeEmu = makeFakeAndroidEmulatorDriver({
          inspect: (inspectInput) => ({
            emulatorSerial: "emulator-5554",
            driverKind: "agent_device",
            packageName: inspectInput.packageName,
            launchUrl: inspectInput.launchUrl,
            resumedActivity: "com.example.mobileapp/.MainActivity",
            activityStack: ["com.example.mobileapp/.MainActivity"],
            focus: {
              before: "com.example.mobileapp/.MainActivity",
              after: "com.example.mobileapp/.MainActivity",
            },
            visibleTexts: [],
            uiHierarchy: parsed.nodes,
            ...(parsed.screenText ? { screenText: parsed.screenText } : {}),
            backNavigation: null,
            crashReports: [],
            logcatErrors: [],
            layoutIssues: [],
            screenshotPng: MINIMAL_PNG_BYTES,
            assertionsExecuted: 1,
          }),
        });
        const testLayer = AndroidVerifierPlugin.layer.pipe(
          Layer.provideMerge(fakeB2.layer),
          Layer.provideMerge(fakeEmu.layer),
          Layer.provideMerge(
            AndroidVerifierPlugin.layerFakeAndroidApkTargetInspector(() => ({
              headRevision: HEAD_REV,
              buildId: ANDROID_BUILD_ID,
              apkPath: "/workspace/mobile/android/app-release.apk",
              packageName: "com.example.mobileapp",
              binaryKind: "android_emulator_apk",
              platform: "android",
            })),
          ),
        );
        return Effect.gen(function* () {
          const verdictPort = yield* VerdictPort;
          const artifactStore = yield* ArtifactStorePort;
          const plugin = yield* AndroidVerifierPlugin.AndroidVerifierPlugin;
          const criterion = makeCriterion(
            "crit:android:home",
            "android",
            "Home",
            "Displays 'Welcome'",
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
            buildId: ANDROID_BUILD_ID,
            repoPath: TrimmedNonEmptyString.make("/workspace/mobile"),
            viewers: [OWNER],
            criteria: [criterion],
            preset: ANDROID_PRESET,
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
        const reviewed = yield* verifyScreen("Submit", []);
        const annotatedScreen: ScreenText | undefined = reviewed.recorded;
        if (!annotatedScreen) throw new Error("The reviewed run recorded no screen text");
        assert.deepStrictEqual(
          annotatedScreen.boxes.map((box) => [box.text, box.button]),
          [
            ["Welcome", undefined],
            ["Submit", "Submit"],
          ],
        );
        const onButton = { x: 0.15, y: 0.55, width: 0.25, height: 0.03 };
        const onWelcome = { x: 0.1, y: 0.05, width: 0.3, height: 0.02 };
        const rename = (markId: string, region: typeof onButton) => ({
          markId,
          note: "Rename button to 'Archive'",
          region,
          annotatedScreen,
        });

        const renamed = yield* verifyScreen("Archive", [
          rename("on-button", onButton),
          rename("elsewhere", onWelcome),
        ]);
        assert.deepStrictEqual(
          renamed.output.markDispositions?.map((mark) => mark.status),
          ["changed", "unchanged"],
        );
        assert.include(
          renamed.output.markDispositions?.[0]?.reason ?? "",
          AndroidVerifierPlugin.ANDROID_MARK_CHECK_PROVEN_ON,
        );
        assert.strictEqual(renamed.output.observations[0]?.verdict, "fail");

        const changedOnly = yield* verifyScreen("Archive", [rename("on-button", onButton)]);
        assert.strictEqual(changedOnly.output.observations[0]?.verdict, "pass");

        const untouched = yield* verifyScreen("Submit", [rename("on-button", onButton)]);
        assert.strictEqual(untouched.output.markDispositions?.[0]?.status, "unchanged");
        assert.strictEqual(untouched.output.observations[0]?.verdict, "fail");

        const unplaced = yield* verifyScreen("Archive", [rename("on-button", onButton)], false);
        assert.strictEqual(unplaced.output.markDispositions?.[0]?.status, "unchecked");
        assert.include(unplaced.output.markDispositions?.[0]?.reason ?? "", "no screen positions");
        assert.strictEqual(unplaced.output.observations[0]?.verdict, "blocked");
        assert.strictEqual(unplaced.output.observations[0]?.blockedCause, "no_check_executed");

        const unread = yield* verifyScreen("Archive", [
          { markId: "on-button", note: "Rename button to 'Archive'", region: onButton },
        ]);
        assert.strictEqual(unread.output.markDispositions?.[0]?.status, "unchecked");
        assert.strictEqual(unread.output.observations[0]?.verdict, "blocked");
      });
    },
  );

  // The review lane's repro M1/M2: binaries left in a working tree from an earlier head.
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const staleRepo = () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-stale-"));
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "verifier@example.invalid");
    git(dir, "config", "user.name", "verifier");
    NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), "ios/build/\nandroid/app/build/\n");
    NodeFS.writeFileSync(NodePath.join(dir, "App.tsx"), "export const title = 'Old title';\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "A");
    const app = NodePath.join(dir, "ios/build/Build/Products/Release-iphonesimulator/App.app");
    NodeFS.mkdirSync(app, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(app, "Info.plist"),
      `<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.example.mobileapp</string><key>CFBundleExecutable</key><string>App</string></dict></plist>`,
    );
    NodeFS.writeFileSync(NodePath.join(app, "App"), "binary built at head A");
    const apkDir = NodePath.join(dir, "android/app/build/outputs/apk/release");
    NodeFS.mkdirSync(apkDir, { recursive: true });
    const apk = NodePath.join(apkDir, "app-release.apk");
    NodeFS.writeFileSync(apk, testApk("com.example.mobileapp", "apk built at head A"));
    NodeFS.writeFileSync(NodePath.join(dir, "App.tsx"), "export const title = 'New title';\n");
    git(dir, "commit", "-qam", "B");
    return { dir, head: git(dir, "rev-parse", "HEAD"), app, apk };
  };

  it.effect("never verifies a binary it did not build at the head (M1, M2)", () =>
    Effect.gen(function* () {
      const repo = staleRepo();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(repo.dir, { recursive: true, force: true })),
      );
      const runInput = (buildId: string, criterion: CriterionSpec) => ({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        intentRevision: INTENT_REV,
        headRevision: TrimmedNonEmptyString.make(repo.head),
        buildId: TrimmedNonEmptyString.make(buildId),
        repoPath: TrimmedNonEmptyString.make(repo.dir),
        viewers: [OWNER] as const,
        criteria: [criterion],
      });
      const runAndroid = (buildId: string) =>
        Effect.gen(function* () {
          const verdicts = yield* VerdictPort;
          const criterion = makeCriterion(
            "crit:android:title",
            "android",
            "Home",
            'Displays "Home Feed"',
          );
          yield* verdicts.freezeCriteria({
            requestId: REQUEST_ID,
            intentRevision: INTENT_REV,
            criteria: [criterion],
          });
          const plugin = yield* AndroidVerifierPlugin.AndroidVerifierPlugin;
          const out = yield* plugin.verify({
            ...runInput(buildId, criterion),
            preset: ANDROID_PRESET,
          });
          const run = yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId: RUN_ID });
          return { observation: out.observations[0], accepted: run.acceptance.accepted };
        }).pipe(
          Effect.provide(
            AndroidVerifierPlugin.layer.pipe(
              Layer.provideMerge(makeFakeB2Layer().layer),
              Layer.provideMerge(makeFakeAndroidEmulatorDriver().layer),
              Layer.provideMerge(AndroidVerifierPlugin.layerLiveAndroidApkTargetInspector),
            ),
          ),
        );
      const runIos = (buildId: string) =>
        Effect.gen(function* () {
          const verdicts = yield* VerdictPort;
          const criterion = makeCriterion("crit:ios:title", "ios", "Home", "Displays 'New title'");
          yield* verdicts.freezeCriteria({
            requestId: REQUEST_ID,
            intentRevision: INTENT_REV,
            criteria: [criterion],
          });
          const plugin = yield* IosVerifierPlugin.IosVerifierPlugin;
          const out = yield* plugin.verify({ ...runInput(buildId, criterion), preset: IOS_PRESET });
          const run = yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId: RUN_ID });
          return { observation: out.observations[0], accepted: run.acceptance.accepted };
        }).pipe(
          Effect.provide(
            IosVerifierPlugin.layer.pipe(
              Layer.provideMerge(makeFakeB2Layer().layer),
              Layer.provideMerge(makeFakeIosSimulatorDriver().layer),
              Layer.provideMerge(layerFakeIosAccountProvider()),
              Layer.provideMerge(IosVerifierPlugin.layerLiveIosAppTargetInspector),
            ),
          ),
        );

      const manifestId = `build:${repo.head.slice(0, 12)}:0123456789ab`;
      const binaryIds = {
        ios: IosVerifierPlugin.computeIosAppBuildIdentity(repo.app).buildId,
        android: AndroidVerifierPlugin.computeAndroidApkBuildIdentity(repo.apk).buildId,
      };
      for (const [name, result] of [
        ["M1 android", yield* runAndroid(manifestId)],
        ["M1 ios", yield* runIos(manifestId)],
        ["M2 android", yield* runAndroid(binaryIds.android)],
        ["M2 ios", yield* runIos(binaryIds.ios)],
      ] as const) {
        assert.strictEqual(result.observation?.verdict, "blocked", name);
        assert.strictEqual(result.observation?.blockedCause, "missing_artifact", name);
        assert.include(result.observation?.observed ?? "", "never accepted", name);
        assert.isFalse(result.accepted, name);
      }
    }).pipe(Effect.scoped),
  );
});

// AND-2: contract-shaped dumps. Bridges report no hit-test, so text under a later view that may be
// opaque is undecided, never displayed.
it("never reads text under the app's own later overlay as displayed (AND-2)", () => {
  const PKG = "com.example.mobileapp";
  const node = (text: string, bounds: string, children = "") =>
    `<node index="0" text="${text}" resource-id="" class="android.widget.${children ? "FrameLayout" : "TextView"}" package="${PKG}" content-desc="" clickable="false" enabled="true" bounds="${bounds}"${children ? `>${children}</node>` : " />"}`;
  const evaluate = (expectation: string, ...nodes: ReadonlyArray<string>) => {
    const { nodes: uiHierarchy } = parseUiAutomatorDump(
      `<hierarchy rotation="0">${node("", "[0,0][1080,2400]", nodes.join(""))}</hierarchy>`,
      { width: 1080, height: 2400 },
      PKG,
    );
    return AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
      makeCriterion("crit:android:overlay", "android", "Overlay", expectation),
      {
        emulatorSerial: "emulator-5554",
        driverKind: "adb",
        packageName: PKG,
        launchUrl: null,
        resumedActivity: `${PKG}/.MainActivity`,
        activityStack: [`${PKG}/.MainActivity`],
        focus: { before: `${PKG}/.MainActivity`, after: `${PKG}/.MainActivity` },
        visibleTexts: [],
        uiHierarchy,
        backNavigation: null,
        crashReports: [],
        logcatErrors: [],
        layoutIssues: [],
        appProcessAlive: true,
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
      },
    );
  };
  const order = node("Order placed", "[40,600][600,680]");
  const overlay = node("", "[0,0][1080,2400]", node("Payment failed", "[0,1100][1080,1200]"));

  const covered = evaluate('Displays "Order placed"', order, overlay);
  assert.strictEqual(covered.verdict, "blocked", covered.observedSummary);
  assert.include(covered.observedSummary, "under another view");
  assert.strictEqual(evaluate('Displays "Payment failed"', order, overlay).verdict, "pass");
  // E4: a later view the size of the screen covers even with nothing in it. E1: so does one
  // whose edge only cuts through the text.
  for (const later of [
    node("", "[0,0][1080,2400]", node("", "[0,0][10,10]")),
    node("", "[0,640][1080,2400]", node("Payment failed", "[0,1100][1080,1200]")),
  ]) {
    const result = evaluate('Displays "Order placed"', order, later);
    assert.strictEqual(result.verdict, "blocked", result.observedSummary);
    assert.include(result.observedSummary, "under another view");
  }
  // A later view beside the text leaves it displayed.
  assert.strictEqual(
    evaluate(
      'Displays "Order placed"',
      order,
      node("", "[0,2200][1080,2400]", node("Home", "[40,2250][200,2350]")),
    ).verdict,
    "pass",
  );
});

it("counts another package's views as cover and for absences, never for presence (AND-1)", () => {
  const PKG = "com.example.mobileapp";
  const nodeOf =
    (pkg: string) =>
    (text: string, bounds: string, children = "") =>
      `<node index="0" text="${text}" resource-id="" class="android.widget.${children ? "FrameLayout" : "TextView"}" package="${pkg}" content-desc="" clickable="false" enabled="true" bounds="${bounds}"${children ? `>${children}</node>` : " />"}`;
  const app = (...children: ReadonlyArray<string>) =>
    nodeOf(PKG)("", "[0,0][1080,2400]", children.join(""));
  const system = nodeOf("com.android.systemui");
  const evaluate = (expectation: string, ...windows: ReadonlyArray<string>) =>
    AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
      makeCriterion("crit:android:foreign", "android", "Foreign", expectation),
      {
        emulatorSerial: "emulator-5554",
        driverKind: "adb",
        packageName: PKG,
        launchUrl: null,
        resumedActivity: `${PKG}/.MainActivity`,
        activityStack: [`${PKG}/.MainActivity`],
        focus: { before: `${PKG}/.MainActivity`, after: `${PKG}/.MainActivity` },
        visibleTexts: [],
        uiHierarchy: parseUiAutomatorDump(
          `<hierarchy rotation="0">${windows.join("")}</hierarchy>`,
          { width: 1080, height: 2400 },
          PKG,
        ).nodes,
        backNavigation: null,
        crashReports: [],
        logcatErrors: [],
        layoutIssues: [],
        appProcessAlive: true,
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
      },
    );
  const saved = nodeOf(PKG)("Saved", "[0,300][1080,360]");

  // E3: a system dialog over the app's text.
  const dialog = system("", "[0,0][1080,2400]", system("Payment failed", "[0,1100][1080,1200]"));
  const covered = evaluate('Displays "Saved"', app(saved), dialog);
  assert.strictEqual(covered.verdict, "blocked", covered.observedSummary);
  assert.include(covered.observedSummary, "under another view");
  assert.strictEqual(evaluate('Displays "Payment failed"', app(saved), dialog).verdict, "fail");

  // A5: a hung app's heading sits above a small centred system dialog that does not cover it.
  const anr = nodeOf("android")("MobileApp isn't responding", "[100,900][980,1400]");
  for (const expectation of [
    'Displays "Saved"',
    "The screen displays 'Saved' and does not show 'responding'.",
  ]) {
    const hung = evaluate(expectation, app(saved), anr);
    assert.strictEqual(hung.verdict, "blocked", hung.observedSummary);
    assert.include(hung.observedSummary, `The system shows "MobileApp isn't responding"`);
  }
  // Another app's text with the forbidden words is never the app's either.
  const other = nodeOf("com.other.app")("Saved offline", "[100,900][980,1000]");
  const elsewhere = evaluate(
    "The screen displays 'Saved' and does not show 'offline'.",
    app(saved),
    other,
  );
  assert.strictEqual(elsewhere.verdict, "blocked", elsewhere.observedSummary);
  assert.include(elsewhere.observedSummary, "shown by another app or the system");

  // Another package's view drawn over any of the app's text means the screen may not be the app's.
  const draft = nodeOf(PKG)("Draft", "[0,1500][1080,1560]");
  const toast = system("Copied", "[0,1520][1080,1600]");
  const overApp = evaluate(
    "The screen displays 'Saved' and does not show 'Error'.",
    app(saved, draft),
    toast,
  );
  assert.strictEqual(overApp.verdict, "blocked", overApp.observedSummary);
  assert.include(overApp.observedSummary, "1 item from another app or the system is drawn over");

  // One the app draws over, or the status bar beside its text, neither covers nor counts for a
  // presence; an absence still needs the whole screen in one window (MB-8).
  const wallpaper = system("Wallpaper", "[0,0][1080,2400]");
  const clock = system("", "[0,0][1080,60]", system("12:00", "[20,10][120,50]"));
  for (const windows of [
    [wallpaper, app(saved)],
    [app(saved), clock],
  ]) {
    assert.strictEqual(evaluate('Displays "Saved"', ...windows).verdict, "pass");
    const absence = evaluate("The screen displays 'Saved' and does not show 'Error'.", ...windows);
    assert.strictEqual(absence.verdict, "blocked", absence.observedSummary);
    assert.include(absence.observedSummary, 'The screen has 2 windows, so the absence of "Error"');
  }
  assert.strictEqual(evaluate('Displays "12:00"', app(saved), clock).verdict, "fail");
});

it("reads the screen only while the app holds focus, and an absence only from a screen it can read (MB-8)", () => {
  const PKG = "com.example.mobileapp";
  const view = (className: string, text: string, bounds: string, children = "") =>
    `<node index="0" text="${text}" resource-id="" class="${className}" package="${PKG}" content-desc="" clickable="false" enabled="true" bounds="${bounds}"${children ? `>${children}</node>` : " />"}`;
  const heading = view("android.widget.TextView", "Saved", "[0,300][1080,360]");
  const screen = (...children: ReadonlyArray<string>) =>
    view("android.widget.FrameLayout", "", "[0,0][1080,2400]", children.join(""));
  const evaluate = (
    expectation: string,
    windows: ReadonlyArray<string>,
    focus: { before: string | null; after: string | null } = {
      before: `${PKG}/.MainActivity`,
      after: `${PKG}/.MainActivity`,
    },
  ) =>
    AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
      makeCriterion("crit:android:focus", "android", "Focus", expectation),
      {
        emulatorSerial: "emulator-5554",
        driverKind: "adb",
        packageName: PKG,
        launchUrl: null,
        resumedActivity: `${PKG}/.MainActivity`,
        activityStack: [`${PKG}/.MainActivity`],
        focus,
        visibleTexts: [],
        uiHierarchy: parseUiAutomatorDump(
          `<hierarchy rotation="0">${windows.join("")}</hierarchy>`,
          { width: 1080, height: 2400 },
          PKG,
        ).nodes,
        backNavigation: null,
        crashReports: [],
        logcatErrors: [],
        layoutIssues: [],
        appProcessAlive: true,
        screenshotPng: MINIMAL_PNG_BYTES,
        assertionsExecuted: 1,
      },
    );
  const shows = 'Displays "Saved"';
  const absent = "The screen displays 'Saved' and does not show 'Error'.";
  assert.strictEqual(evaluate(shows, [screen(heading)]).verdict, "pass");
  assert.strictEqual(evaluate(absent, [screen(heading)]).verdict, "pass");

  // Focus held by anything but the app, unread, or moving during the read: nothing is checked.
  for (const [focus, said] of [
    [
      {
        before: "Application Not Responding: com.other.app",
        after: "Application Not Responding: com.other.app",
      },
      "Application Not Responding: com.other.app had focus instead of com.example.mobileapp",
    ],
    [
      { before: "com.android.systemui/.Keyguard", after: "com.android.systemui/.Keyguard" },
      "com.android.systemui/.Keyguard had focus instead of",
    ],
    [{ before: `${PKG}/.MainActivity`, after: null }, "Which window had focus could not be read"],
    [
      { before: `${PKG}/.MainActivity`, after: "com.other.app/.Main" },
      `Focus moved from ${PKG}/.MainActivity to com.other.app/.Main`,
    ],
  ] as const) {
    const result = evaluate(shows, [screen(heading)], focus);
    assert.strictEqual(result.verdict, "blocked", result.observedSummary);
    assert.include(result.observedSummary, said);
  }
  // The system's report about this app in front of it is the app's failure.
  const hung = `Application Not Responding: ${PKG}`;
  const own = evaluate(shows, [screen(heading)], { before: hung, after: hung });
  assert.strictEqual(own.verdict, "fail", own.observedSummary);
  assert.include(own.observedSummary, `the system showed "${hung}" in front of the app`);

  // A surface the dump cannot read may draw anything: presences hold, absences are not checked.
  for (const [surface, name] of [
    [view("android.view.SurfaceView", "", "[0,400][1080,1400]"), "SurfaceView"],
    [view("android.webkit.WebView", "", "[0,400][1080,1400]"), "WebView"],
    // Page text that is off screen or hidden does not make a WebView readable (W4, W5).
    [
      view(
        "android.webkit.WebView",
        "",
        "[0,400][1080,1400]",
        view("android.widget.TextView", "Title", "[0,-500][1080,-400]"),
      ),
      "WebView",
    ],
    [
      view(
        "android.webkit.WebView",
        "",
        "[0,400][1080,1400]",
        `<node index="0" text="Title" class="android.view.View" package="${PKG}" content-desc="" visible-to-user="false" bounds="[0,420][1080,480]" />`,
      ),
      "WebView",
    ],
  ] as const) {
    assert.strictEqual(evaluate(shows, [screen(heading, surface)]).verdict, "pass");
    const result = evaluate(absent, [screen(heading, surface)]);
    assert.strictEqual(result.verdict, "blocked", result.observedSummary);
    assert.include(result.observedSummary, `The screen has a ${name} the verifier cannot read`);
  }
  // A WebView whose page text is in the dump is read like any other view.
  const page = view(
    "android.webkit.WebView",
    "",
    "[0,400][1080,1400]",
    view("android.widget.TextView", "Welcome", "[0,420][1080,480]"),
  );
  assert.strictEqual(evaluate(absent, [screen(heading, page)]).verdict, "pass");
});

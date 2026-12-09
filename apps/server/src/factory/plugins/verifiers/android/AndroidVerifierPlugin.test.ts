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

import { makeFakeB2Layer } from "../../../b2/fakes/FakeB2Ports.ts";
import { ArtifactStorePort } from "../../../b2/ports/ArtifactStorePort.ts";
import { VerdictPort } from "../../../b2/ports/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import { layerFakeIosAccountProvider } from "../ios/IosAccountProvider.ts";
import { makeFakeIosSimulatorDriver } from "../ios/IosSimulatorDriver.ts";
import * as IosVerifierPlugin from "../ios/IosVerifierPlugin.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import {
  layerAdbAndroidEmulatorDriver,
  makeAdbAndroidEmulatorDriver,
  makeFakeAndroidEmulatorDriver,
} from "./AndroidEmulatorDriver.ts";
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
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.version, "1.0.0");
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.kind, "verifier");
    assert.deepStrictEqual(
      [...ANDROID_VERIFIER_MANIFEST.capabilities],
      ["android.emulator", "evidence.write"],
    );
    assert.deepStrictEqual([...ANDROID_VERIFIER_MANIFEST.secretNames], []);
  });

  it("computes deterministic android-apk-build digest from local .apk file", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-apk-digest-"));
    const apkPath = NodePath.join(tmpDir, "app-release.apk");
    try {
      NodeFS.writeFileSync(apkPath, Buffer.from("apk-bytes-v1"));
      const first = AndroidVerifierPlugin.computeAndroidApkBuildIdentity(
        apkPath,
        "com.example.mobileapp",
      );
      const second = AndroidVerifierPlugin.computeAndroidApkBuildIdentity(
        apkPath,
        "com.example.mobileapp",
      );
      assert.strictEqual(first.buildId, second.buildId);
      assert.match(first.buildId, /^android-apk-build:[a-f0-9]{24}$/);

      NodeFS.writeFileSync(apkPath, Buffer.from("apk-bytes-v2"));
      const mutated = AndroidVerifierPlugin.computeAndroidApkBuildIdentity(
        apkPath,
        "com.example.mobileapp",
      );
      assert.notStrictEqual(mutated.buildId, first.buildId);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.effect(
    "executes Android-only hardware Back navigation, binds 8-field platform='android' artifacts, and proves iOS verdicts NEVER satisfy Android criteria",
    () => {
      const fakeB2 = makeFakeB2Layer();
      const fakeIosSim = makeFakeIosSimulatorDriver({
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
            runtimeVersion: "1.0.0",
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
          readonly binaryKind: string;
          readonly backNavigation: {
            readonly poppedActivity: boolean;
            readonly mode: string;
          } | null;
        };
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
      }) => {
        const fakeB2 = makeFakeB2Layer();
        const fakeEmu = makeFakeAndroidEmulatorDriver({
          ...(opts.failBootWith !== undefined ? { failBootWith: opts.failBootWith } : {}),
          ...(opts.initialActivityStack !== undefined
            ? { initialActivityStack: opts.initialActivityStack }
            : {}),
          ...(opts.assertionsExecuted !== undefined
            ? {
                inspect: (inspectInput, { backNavigation }) => ({
                  emulatorSerial: "emulator-5554",
                  driverKind: "adb",
                  packageName: inspectInput.packageName,
                  launchUrl: inspectInput.launchUrl,
                  resumedActivity: "com.example.mobileapp/.MainActivity",
                  activityStack: ["com.example.mobileapp/.MainActivity"],
                  visibleTexts: ["Home Feed"],
                  uiHierarchy: [],
                  backNavigation,
                  crashReports: [],
                  logcatErrors: [],
                  layoutIssues: [],
                  screenshotPng: MINIMAL_PNG_BYTES,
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
              packageName: "com.example.mobileapp",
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

        const zeroChecks = yield* runScenario({ assertionsExecuted: 0 });
        assert.strictEqual(zeroChecks.observations[0]?.verdict, "blocked");
        assert.strictEqual(zeroChecks.observations[0]?.blockedCause, "no_check_executed");

        // Single activity on stack -> gesture back cannot pop -> criterion MUST fail!
        const stuckBack = yield* runScenario({
          initialActivityStack: ["com.example.mobileapp/.DetailActivity"],
        });
        assert.strictEqual(stuckBack.observations[0]?.verdict, "fail");
        assert.include(stuckBack.observations[0]?.observed ?? "", "did not pop activity");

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

        const directEval = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
          directCriterion,
          {
            emulatorSerial: "emulator-5554",
            driverKind: "adb",
            packageName: "com.example.mobileapp",
            launchUrl: null,
            resumedActivity: "com.example.mobileapp/.MainActivity",
            activityStack: ["com.example.mobileapp/.MainActivity"],
            visibleTexts: ["MainActivity"],
            uiHierarchy: [],
            backNavigation: {
              mode: "gesture",
              fromActivity: "com.example.mobileapp/.DetailActivity",
              toActivity: "com.example.mobileapp/.MainActivity",
              stackDepthBefore: 2,
              stackDepthAfter: 1,
              poppedActivity: true,
            },
            crashReports: [],
            logcatErrors: [],
            layoutIssues: [],
            screenshotPng: MINIMAL_PNG_BYTES,
            assertionsExecuted: 1,
          },
        );
        assert.strictEqual(directEval.verdict, "pass");
      });
    },
  );
});

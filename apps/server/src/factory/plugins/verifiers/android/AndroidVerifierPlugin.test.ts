// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds temp git repos for the stale-binary cases.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 digests for Android test criteria.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Creates temp .apk fixtures to verify deterministic buildId hashing.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins temp paths portably in tests.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type {
  AndroidVerifierPresetConfig,
  IosVerifierPresetConfig,
  MobileScreenMarker,
  MobileSetupStep,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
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
import {
  recordedScreenText,
  type MobileJudgingContext,
  type ScreenText,
} from "../VerifierAssertions.ts";
import { binaryManifest, testApk, zipArchive } from "./apkFixture.ts";
import { parseUiAutomatorDump } from "./AndroidUiDump.ts";
import type { MobileCredentials } from "../MobileSignIn.ts";
import * as AndroidVerifierPlugin from "./AndroidVerifierPlugin.ts";
import { ANDROID_VERIFIER_MANIFEST } from "./manifest.ts";
import { REGISTRY_TOKEN_SECRET } from "../MobileBuild.ts";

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

const testAccount = (username: string, secure: string): MobileCredentials => ({
  username,
  password: secure,
});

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
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.version, "1.3.0");
    assert.property(ANDROID_VERIFIER_MANIFEST.configSchema.properties ?? {}, "signIn");
    assert.property(ANDROID_VERIFIER_MANIFEST.configSchema.properties ?? {}, "session");
    assert.property(ANDROID_VERIFIER_MANIFEST.configSchema.properties ?? {}, "sourcePaths");
    assert.strictEqual(ANDROID_VERIFIER_MANIFEST.kind, "verifier");
    assert.deepStrictEqual(
      [...ANDROID_VERIFIER_MANIFEST.capabilities],
      ["android.emulator", "evidence.write"],
    );
    // A private registry's read token, then the test account and session token a project binds;
    // never an EAS or publication credential.
    assert.deepStrictEqual(
      [...ANDROID_VERIFIER_MANIFEST.secretNames],
      [REGISTRY_TOKEN_SECRET, "SIGN_IN_USERNAME", "SIGN_IN_PASSWORD", "SESSION_TOKEN"],
    );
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
        // A blocked read keeps its screenshot, tree and crash log, as on iOS (#52).
        assert.lengthOf(textOnly.observations[0]?.artifactIds ?? [], 3);
        const checked = { assertionsExecuted: 1, expectationText: 'Displays "Home Feed"' };
        assert.strictEqual((yield* runScenario(checked)).observations[0]?.verdict, "pass");
        const partial = yield* runScenario({
          ...checked,
          screenshotPng: MINIMAL_PNG_BYTES.slice(0, -12),
        });
        assert.strictEqual(partial.observations[0]?.blockedCause, "missing_artifact");
        // No screenshot to keep, but the tree and crash log are kept.
        assert.lengthOf(partial.observations[0]?.artifactIds ?? [], 2);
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

  // A grayscale PNG the size of the Pixel 8 screen the fixtures were captured on.
  const pixel8Png = (pixels: Uint8Array) => {
    const chunk = (type: string, data: Uint8Array) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(NodeZlib.crc32(body), 8 + data.length);
      return out;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1080, 0);
    header.writeUInt32BE(2400, 4);
    header[8] = 8;
    return new Uint8Array(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IDAT", NodeZlib.deflateSync(pixels)),
        chunk("IEND", new Uint8Array()),
      ]),
    );
  };
  const pixel8Screenshot = pixel8Png(new Uint8Array(2400 * 1081));

  // Stands in for `adb` with recorded-shape output; no emulator runs. Unlisted commands print nothing.
  // A list answers its calls in order and repeats its last entry.
  const fakeAdb = (
    outputs: Readonly<Record<string, string | ReadonlyArray<string>>>,
    device: Partial<AndroidVerifierPresetConfig> = {},
    settle: AndroidEmulatorDriver.AdbAndroidEmulatorDriverOptions = {
      settleIntervalMs: 1,
      settleTimeoutMs: 50,
    },
    screenshot: Uint8Array = MINIMAL_PNG_BYTES,
  ) =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-adb-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      NodeFS.writeFileSync(NodePath.join(dir, "screen.png"), screenshot);
      // The app holds focus unless a case says otherwise; matched before the broader "dumpsys".
      const focused = `  mCurrentFocus=Window{1a2b3c u0 ${ANDROID_PRESET.packageName}/.MainActivity}\n`;
      const launcher = `priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n${device.packageName ?? ANDROID_PRESET.packageName}/.MainActivity\n`;
      const withFocus = { "'window'": focused, "'resolve-activity'": launcher, ...outputs };
      const cases = Object.entries(withFocus).map(([pattern, output], index) => {
        const answers = typeof output === "string" ? [output] : output;
        answers.forEach((answer, at) =>
          NodeFS.writeFileSync(NodePath.join(dir, `out${index}_${at}`), answer),
        );
        const last = answers.length - 1;
        return (
          `  *"${pattern}"*) n=$(cat '${dir}/n${index}' 2>/dev/null || echo 0); ` +
          `echo $((n + 1)) > '${dir}/n${index}'; [ $n -gt ${last} ] && n=${last}; ` +
          `cat "${dir}/out${index}_$n" ;;\n`
        );
      });
      const adb = NodePath.join(dir, "adb");
      NodeFS.writeFileSync(
        adb,
        `#!/bin/sh\necho "$*" >> '${dir}/calls'\ncase "$*" in\n  *screencap*) cat '${dir}/screen.png' ;;\n${cases.join("")}esac\n`,
        { mode: 0o755 },
      );
      const session = yield* makeAdbAndroidEmulatorDriver(settle).openSession({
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
  // Time moves only when a wait between reads ends, so the settle deadline allows the same reads
  // however slowly the fake adb processes run on a loaded machine.
  const withWaitedClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Clock.Clock, (live) => {
      const start = live.currentTimeMillisUnsafe();
      let waited = 0;
      const now = () => start + waited;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now),
        currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => BigInt(waited) * 1_000_000n,
        monotonicTimeNanos: Effect.sync(() => BigInt(waited) * 1_000_000n),
        sleep: (duration) =>
          live
            .sleep(duration)
            .pipe(Effect.andThen(Effect.sync(() => void (waited += Duration.toMillis(duration))))),
      };
      return effect.pipe(Effect.provideService(Clock.Clock, clock));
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
      const { session } = yield* fakeAdb({ uiautomator: homeFeedDump });
      const backCriterion = makeCriterion(
        "crit:android:unread-back",
        "android",
        "Back",
        "Hardware back navigation returns to 'MainActivity'.",
      );

      const plain = yield* session.inspect(inspectFor(homeLabel));
      // The stack is unread; the focus line still says which app is in front (E4).
      assert.deepStrictEqual(plain.activityStack, []);
      assert.strictEqual(plain.resumedActivity, "com.example.mobileapp/.MainActivity");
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
        resumedActivity: "",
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
        "Not read on this run, so not checked: crash reports, crashes in logcat, layout issues, whether the app was running.",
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

  // Real output from a Pixel 8 emulator on API 36 (fixtures/api36-*).
  const fixture = (name: string) =>
    NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const LIVE = TrimmedNonEmptyString.make("dev.anduril.livefixture");
  const liveDevice = {
    packageName: LIVE,
    appLinkSchemes: [TrimmedNonEmptyString.make("livefixture")],
  };
  const liveInspect = (criterion: CriterionSpec) => ({
    ...inspectFor(criterion),
    packageName: LIVE,
  });
  const liveFocus = (window = "697ab8") =>
    fixture("api36-dumpsys-window-modal.txt").replace(
      "mCurrentFocus=Window{508cdc4",
      `mCurrentFocus=Window{${window}`,
    );

  it.live("opens the launcher activity by name, and a launchUrl as before (E2)", () =>
    Effect.gen(function* () {
      const plain = yield* fakeAdb({ uiautomator: homeFeedDump });
      yield* plain.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      assert.include(
        plain.calls(),
        "'cmd' 'package' 'resolve-activity' '--brief' '-c' 'android.intent.category.LAUNCHER' 'com.example.mobileapp'",
      );
      assert.include(plain.calls(), "'am' 'start' '-W' '-n' 'com.example.mobileapp/.MainActivity'");
      assert.notInclude(plain.calls(), "monkey");

      const linked = yield* fakeAdb({ uiautomator: homeFeedDump });
      yield* linked.session.launch({
        packageName: ANDROID_PRESET.packageName,
        launchUrl: "mobileapp://detail",
      });
      assert.include(
        linked.calls(),
        "'am' 'start' '-W' '-a' 'android.intent.action.VIEW' '-d' 'mobileapp://detail' 'com.example.mobileapp'",
      );
      assert.notInclude(linked.calls(), "resolve-activity");

      const noLauncher = yield* fakeAdb({ "'resolve-activity'": "No activity found\n" });
      const refused = yield* Effect.flip(
        noLauncher.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null }),
      );
      assert.strictEqual(refused.reason, "launch_failed");
      assert.include(
        refused.message,
        'it has no launcher activity (Android answered "No activity found")',
      );
      assert.notInclude(noLauncher.calls(), "'am' 'start'");

      const missing = yield* fakeAdb({
        "'am' 'start'":
          "Starting: Intent { cmp=com.example.mobileapp/.MainActivity }\nError type 3\nError: Activity class {com.example.mobileapp/com.example.mobileapp.MainActivity} does not exist.\n",
      });
      const failed = yield* Effect.flip(
        missing.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null }),
      );
      assert.strictEqual(failed.reason, "launch_failed");
      assert.include(failed.message, "Error type 3");
    }).pipe(Effect.scoped),
  );

  it.live("never fails a healthy release launch on its logcat errors (E3)", () =>
    Effect.gen(function* () {
      const healthy = yield* fakeAdb(
        {
          "'date'": "1765588800\n",
          "'ps'": `  PID NAME\n17574 ${LIVE}\n`,
          "'*:E'": fixture("api36-launch.logcat.txt"),
          "'window'": liveFocus(),
          uiautomator: fixture("api36-home.windows.xml"),
        },
        liveDevice,
        undefined,
        pixel8Screenshot,
      );
      yield* healthy.session.launch({ packageName: LIVE, launchUrl: null });
      const shown = makeCriterion("crit:android:heading", "android", "Home", 'Shows "Item list"');
      const fine = yield* healthy.session.inspect(liveInspect(shown));
      assert.deepStrictEqual(fine.logcatErrors, []);
      assert.strictEqual(fine.logcatOtherErrors?.length, 6);
      const verdict = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(shown, fine);
      assert.strictEqual(verdict.verdict, "pass", verdict.observedSummary);
    }).pipe(Effect.scoped),
  );

  // A dev build's LogBox, from the live-check fixture on a real emulator (api36-logbox-*).
  it.live("closes LogBox notices, judges the screen under them and fails a redbox (#30)", () =>
    Effect.gen(function* () {
      const screenOf = (dumps: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const adb = yield* fakeAdb(
            {
              "'window'": liveFocus(),
              uiautomator: dumps.map((name) => fixture(`api36-${name}.windows.xml`)),
            },
            liveDevice,
            undefined,
            pixel8Screenshot,
          );
          const judge = (expectation: string) =>
            Effect.gen(function* () {
              const criterion = makeCriterion(
                "crit:android:logbox",
                "android",
                "Notes",
                expectation,
              );
              const observation = yield* adb.session.inspect(liveInspect(criterion));
              return {
                observation,
                verdict: AndroidVerifierPlugin.evaluateAndroidCriterionObservation(criterion, {
                  ...observation,
                  resumedActivity: `${LIVE}/.MainActivity`,
                }),
              };
            });
          return { ...adb, judge };
        });

      // Two notices: each is closed with its own close button, then the screen is judged.
      // Each tap is followed by reads until two in a row match.
      const tapped = "logbox-notice-x-tapped";
      const notices = yield* screenOf([
        "logbox-notice",
        tapped,
        tapped,
        tapped,
        "logbox-dismissed",
      ]);
      const closed = yield* notices.judge('Shows "Item notes"');
      assert.strictEqual(closed.verdict.verdict, "pass", closed.verdict.observedSummary);
      // The newest notice is at the bottom; the one above moves down into its place.
      assert.strictEqual(notices.calls().split("'input' 'tap' '998' '2209'").length - 1, 2);
      assert.deepStrictEqual(closed.observation.logBoxDismissed, [
        'notice "Fixture logged error: the price feed is unavailable"',
        'notice "Open debugger to view warnings."',
      ]);
      assert.include(
        closed.verdict.observedSummary,
        `closed React Native's LogBox, which is not a crash: notice "Fixture logged error: the price feed is unavailable"; notice "Open debugger to view warnings."`,
      );

      // A notice left on screen is not the app's text, either way.
      const evaluate = (dump: string, expectation: string) => {
        const criterion = makeCriterion("crit:android:logbox", "android", "Notes", expectation);
        const nodes = parseUiAutomatorDump(
          fixture(`api36-${dump}.windows.xml`),
          { width: 1080, height: 2400 },
          LIVE,
        ).nodes;
        return AndroidVerifierPlugin.evaluateAndroidCriterionObservation(criterion, {
          emulatorSerial: "emulator-5554",
          driverKind: "adb",
          packageName: LIVE,
          launchUrl: null,
          resumedActivity: `${LIVE}/.MainActivity`,
          activityStack: [`${LIVE}/.MainActivity`],
          visibleTexts: nodes.flatMap((node) =>
            node.visible && !node.underLayer && (node.text || node.contentDesc)
              ? [`${node.text} ${node.contentDesc ?? ""}`.trim()]
              : [],
          ),
          uiHierarchy: nodes,
          backNavigation: null,
          crashReports: [],
          logcatErrors: [],
          layoutIssues: null,
          appProcessAlive: true,
          focus: { before: `${LIVE}/.MainActivity`, after: `${LIVE}/.MainActivity` },
          focusedWindowType: "BASE_APPLICATION",
          screenshotPng: MINIMAL_PNG_BYTES,
          assertionsExecuted: 1,
        });
      };
      for (const [expectation, verdict] of [
        ['Shows "Item notes"', "pass"],
        ['Shows "Item notes" and does not show "price feed"', "pass"],
        ['Shows "Fixture logged error: the price feed is unavailable"', "fail"],
      ] as const) {
        const result = evaluate("logbox-notice", expectation);
        assert.strictEqual(result.verdict, verdict, `${expectation}: ${result.observedSummary}`);
      }
      // A panel that would not close covers the app.
      const covered = evaluate("logbox-console-error", 'Shows "Item notes"');
      assert.strictEqual(covered.verdict, "blocked", covered.observedSummary);
      assert.include(covered.observedSummary, "covered the app and could not be closed");

      // A render error is never closed: it fails and says which error the app showed.
      const redbox = yield* screenOf(["logbox-render-error"]);
      const broken = yield* redbox.judge('Shows "Item notes"');
      assert.strictEqual(broken.verdict.verdict, "fail", broken.verdict.observedSummary);
      assert.include(
        broken.verdict.observedSummary,
        `React Native's error screen instead of its own: Render Error "Fixture render error: the item data is missing"`,
      );
      assert.notInclude(redbox.calls(), "'input' 'tap'");
      // So is the native redbox a bundle that never loaded shows.
      const native = evaluate("redbox-unable-to-load", 'Shows "Item notes"');
      assert.strictEqual(native.verdict, "fail", native.observedSummary);
      assert.include(
        native.observedSummary,
        'error screen instead of its own: Redbox "Unable to load script."',
      );
    }).pipe(Effect.scoped),
  );

  it.live("waits for the app's focus and a still screen before the first read (E6)", () =>
    Effect.gen(function* () {
      const blank = homeFeedDump.replace('text="Home Feed"', 'text=""');
      const fiveReads = { settleIntervalMs: 10, settleTimeoutMs: 50 };
      const loading = yield* fakeAdb(
        { uiautomator: [blank, homeFeedDump, homeFeedDump] },
        {},
        fiveReads,
      );
      yield* loading.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      const ready = yield* loading.session.inspect(inspectFor(homeLabel));
      assert.deepStrictEqual(ready.visibleTexts, ["Home Feed"]);
      assert.isUndefined(ready.unsettled);
      assert.strictEqual(loading.calls().match(/uiautomator dump/g)?.length, 4);

      // A spinner never stops: the last read is judged, and the evidence says so.
      const spinning = yield* fakeAdb(
        {
          uiautomator: Array.from({ length: 200 }, (_, at) =>
            homeFeedDump.replace('bounds="[0,0][1,1]"', `bounds="[0,0][1,${at + 1}]"`),
          ),
        },
        {},
        fiveReads,
      );
      yield* spinning.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      const moving = yield* spinning.session.inspect(inspectFor(homeLabel));
      assert.include(
        moving.unsettled ?? "",
        "The screen did not settle: it was still changing 0.05 s after launch",
      );
      const judged = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, moving);
      assert.include(judged.observedSummary, "The screen did not settle");

      // Two identical trees with no text are an app that has not drawn yet, not a settled screen.
      const empty = yield* fakeAdb({ uiautomator: blank }, {}, fiveReads);
      yield* empty.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      assert.include(
        (yield* empty.session.inspect(inspectFor(homeLabel))).unsettled ?? "",
        "The screen showed no text 0.05 s after launch",
      );

      // Focus never reaches the app: the read names what had it.
      const launcher =
        "  mCurrentFocus=Window{2eade0c u0 com.google.android.apps.nexuslauncher/com.google.android.apps.nexuslauncher.NexusLauncherActivity}\n";
      // A launcher's photo wallpaper makes a screenshot of several megabytes.
      const wallpaper = pixel8Png(
        NodeCrypto.randomBytes(2400 * 1081).map((byte, at) => (at % 1081 === 0 ? 0 : byte)),
      );
      assert.isAbove(wallpaper.length, 2 * 1024 * 1024);
      const elsewhere = yield* fakeAdb(
        { "'window'": launcher, uiautomator: homeFeedDump },
        {},
        fiveReads,
        wallpaper,
      );
      yield* elsewhere.session.launch({ packageName: ANDROID_PRESET.packageName, launchUrl: null });
      const away = yield* elsewhere.session.inspect(inspectFor(homeLabel));
      assert.include(
        away.unsettled ?? "",
        "com.google.android.apps.nexuslauncher/com.google.android.apps.nexuslauncher.NexusLauncherActivity had focus 0.05 s after launch instead of com.example.mobileapp.",
      );
      const blocked = AndroidVerifierPlugin.evaluateAndroidCriterionObservation(homeLabel, away);
      assert.strictEqual(blocked.verdict, "blocked");
      assert.include(
        blocked.observedSummary,
        "NexusLauncherActivity had focus instead of com.example.mobileapp",
      );
    }).pipe(Effect.scoped, withWaitedClock),
  );

  it.live(
    "refuses a device the T3 Device panel holds, and never reads a killed dump as empty (L1, E8)",
    () =>
      Effect.gen(function* () {
        const panel = yield* Effect.flip(
          fakeAdb({ "PID,ARGS": fixture("api36-ps-panel-session.txt"), uiautomator: homeFeedDump }),
        );
        assert.strictEqual(panel.reason, "device_in_use");
        assert.strictEqual(
          panel.message,
          "The T3 Device panel (agent-device) is attached to emulator-5554 and holds Android's screen reader; close the panel or give the verifier its own emulator.",
        );

        const helper = yield* Effect.flip(
          fakeAdb({ "PID,ARGS": "  PID ARGS\n10480 com.callstack.agentdevice.snapshothelper\n" }),
        );
        assert.strictEqual(helper.reason, "device_in_use");

        // The panel attaches after the session opened: the next read is refused, the helper left alone.
        const later = yield* fakeAdb({
          "PID,ARGS": ["  PID ARGS\n", fixture("api36-ps-panel-session.txt")],
          uiautomator: homeFeedDump,
        });
        const attached = yield* Effect.flip(later.session.inspect(inspectFor(homeLabel)));
        assert.strictEqual(attached.reason, "device_in_use");
        assert.notInclude(later.calls(), "snapshothelper");
        assert.notMatch(later.calls(), /'kill'|force-stop' 'com\.callstack/);

        // Killed twice with no panel: a failed screen read, not an empty screen.
        const killed = yield* fakeAdb({ uiautomator: fixture("api36-dump-killed.txt") });
        const unread = yield* Effect.flip(killed.session.inspect(inspectFor(homeLabel)));
        assert.strictEqual(unread.reason, "inspect_failed");
        assert.include(
          unread.message,
          'The screen read failed on emulator-5554: uiautomator dump it printed "Killed", twice.',
        );
        assert.strictEqual(killed.calls().match(/uiautomator dump/g)?.length, 2);

        // A one-off race: killed once, read the second time.
        const race = yield* fakeAdb({
          uiautomator: [fixture("api36-dump-killed.txt"), homeFeedDump],
        });
        assert.deepStrictEqual((yield* race.session.inspect(inspectFor(homeLabel))).visibleTexts, [
          "Home Feed",
        ]);
      }).pipe(Effect.scoped),
  );

  it.live("falls back to the plain dump where --windows is not supported (F8)", () =>
    Effect.gen(function* () {
      const old = yield* fakeAdb({
        "dump --windows": "Error: Unknown option: --windows\n",
        uiautomator: homeFeedDump,
      });
      for (let read = 0; read < 2; read++)
        assert.deepStrictEqual((yield* old.session.inspect(inspectFor(homeLabel))).visibleTexts, [
          "Home Feed",
        ]);
      assert.strictEqual(old.calls().match(/dump --windows/g)?.length, 1);
      assert.strictEqual(old.calls().match(/uiautomator dump \/dev\/tty/g)?.length, 2);

      // Any other failure is not a missing flag: the next read still reads every window.
      const busy = yield* fakeAdb({
        "dump --windows": ["ERROR: could not get idle state.\n", homeFeedDump],
      });
      for (let read = 0; read < 2; read++) yield* busy.session.inspect(inspectFor(homeLabel));
      assert.notMatch(busy.calls(), /uiautomator dump \/dev\/tty/);
    }).pipe(Effect.scoped),
  );

  it.live(
    "judges a modal's own text, and no absence under it, on real modal captures (F3, F13)",
    () =>
      Effect.gen(function* () {
        const screenOf = (dump: string, window: string | ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const { session } = yield* fakeAdb(
              { "'window'": window, uiautomator: fixture(dump) },
              liveDevice,
              undefined,
              pixel8Screenshot,
            );
            return (criterion: CriterionSpec) =>
              Effect.map(session.inspect(liveInspect(criterion)), (observation) =>
                AndroidVerifierPlugin.evaluateAndroidCriterionObservation(criterion, {
                  ...observation,
                  resumedActivity: `${LIVE}/.MainActivity`,
                }),
              );
          });
        // An opaque modal, and a transparent overlay whose dimmed text under it is in no dump.
        for (const [dump, shown, under] of [
          ["api36-modal.windows.xml", "Modal content", "Behind the modal"],
          ["api36-overlay.windows.xml", "Overlay card", "Under the overlay"],
        ] as const) {
          const modal = yield* screenOf(dump, liveFocus("508cdc4"));
          const own = makeCriterion("crit:android:modal", "android", "Modal", `Shows "${shown}"`);
          assert.strictEqual((yield* modal(own)).verdict, "pass", dump);
          const covered = yield* modal(
            makeCriterion(
              "crit:android:under",
              "android",
              "Modal",
              `Shows "${shown}" and does not show "${under}"`,
            ),
          );
          assert.strictEqual(covered.verdict, "blocked", covered.observedSummary);
          assert.include(
            covered.observedSummary,
            "a dialog or modal window of the app (APPLICATION) with focus",
          );
        }

        // The modal closes between the two focus reads; the dump may still hold only the modal.
        const closing = yield* screenOf("api36-modal.windows.xml", [
          liveFocus("508cdc4"),
          liveFocus(),
        ]);
        const raced = yield* closing(
          makeCriterion(
            "crit:android:closing",
            "android",
            "Modal",
            'Shows "Modal content" and does not show "Behind the modal"',
          ),
        );
        assert.strictEqual(raced.verdict, "blocked", raced.observedSummary);
        assert.include(raced.observedSummary, "(APPLICATION) with focus");

        const home = yield* screenOf("api36-home.windows.xml", liveFocus());
        const absent = yield* home(
          makeCriterion(
            "crit:android:home-absent",
            "android",
            "Home",
            'Shows "Item list" and does not show "Behind the modal"',
          ),
        );
        assert.strictEqual(absent.verdict, "pass", absent.observedSummary);
        assert.include(
          absent.observedSummary,
          "Toasts never appear in Android's screen reader output",
        );
      }).pipe(Effect.scoped),
  );

  it.live.each(["flat label", "busy page", "hoisted spinner", "clock"])(
    "judges readable text despite a partial cover (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const node = (attrs: string, body = "") =>
          `<node package="${LIVE}" ${attrs}>${body}</node>`;
        const whole = (body = "") => node('bounds="[0,0][40,40]"', body);
        const prior = node('text="Previous" bounds="[1,29][39,37]"');
        const title = node('text="Item notes" bounds="[1,16][39,24]"');
        const field = node('content-desc="Empty field" bounds="[1,3][39,11]"');
        const spinner = node('class="android.widget.ProgressBar" bounds="[1,31][39,39]"');
        const moving = scenario === "clock";
        const dumps = Array.from({ length: moving ? 30 : 1 }, (_, index) => {
          const details = node(`text="${moving ? index : "Details"}" bounds="[1,3][39,11]"`);
          const page =
            scenario === "flat label"
              ? whole(title + field) + whole()
              : scenario === "hoisted spinner"
                ? whole() + spinner + title + details
                : whole(spinner + title + details);
          return `<hierarchy>${whole(prior + page)}</hierarchy>`;
        });
        const adb = yield* fakeAdb(
          { "'window'": liveFocus(), uiautomator: dumps },
          liveDevice,
          { settleIntervalMs: 5, settleTimeoutMs: moving ? 60 : 500 },
          flatCover,
        );
        yield* adb.session.launch({ packageName: LIVE, launchUrl: null });
        const observed = yield* adb.session.inspect(liveInspect(homeLabel));
        const check = (text: string) =>
          AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
            makeCriterion("crit:android:layers", "android", "Notes", `Shows "${text}"`),
            { ...observed, resumedActivity: `${LIVE}/.MainActivity` },
          );
        assert.isUndefined(observed.starting);
        if (moving) assert.include(observed.unsettled ?? "", "still changing");
        else assert.strictEqual(adb.calls().match(/uiautomator dump/g)?.length, 3);
        assert.strictEqual(check("Item notes").verdict, "pass");
        assert.include(check("Previous").observedSummary, "under another view");
        if (scenario === "flat label") {
          assert.include(check("Empty field").observedSummary, "where the text should appear");
          assert.strictEqual(adb.calls().match(/screencap/g)?.length, 2);
        }
      }).pipe(Effect.scoped),
  );

  it.live("waits for a readiness marker, and taps a preset's setup steps (issues 4, 11)", () =>
    Effect.gen(function* () {
      const home = fixture("api36-home.windows.xml");
      const modal = fixture("api36-modal.windows.xml");
      const launched = (
        dumps: ReadonlyArray<string>,
        setup: {
          readonly readyMarker?: MobileScreenMarker;
          readonly setupSteps?: ReadonlyArray<MobileSetupStep>;
        },
        screenshot?: Uint8Array,
      ) =>
        Effect.gen(function* () {
          // A wide budget: the wait ends on the screen, not the clock, on a busy machine too.
          const adb = yield* fakeAdb(
            { "'window'": liveFocus(), uiautomator: dumps },
            liveDevice,
            {
              settleIntervalMs: 1,
              settleTimeoutMs: 1_000,
            },
            screenshot,
          );
          yield* adb.session.launch({ packageName: LIVE, launchUrl: null, ...setup });
          const observation = yield* adb.session.inspect(liveInspect(homeLabel));
          return { observation, calls: adb.calls() };
        });

      // An inset status bar survives the full-width system bar filter and draws after the app.
      const loading = `<displays><display id="0">
        <window type="TYPE_SYSTEM" bounds="[0,0][1000,63]" focused="false">
          <hierarchy><node package="com.android.systemui" text="12:34" bounds="[20,5][160,60]"/></hierarchy>
        </window>
        <window type="TYPE_APPLICATION" bounds="[0,0][1080,2400]" focused="true">
        <hierarchy><node package="${LIVE}" bounds="[0,0][1080,2400]">
        <node package="${LIVE}" text="Item notes" bounds="[0,200][900,300]"/>
        <node package="${LIVE}" bounds="[0,0][1080,2400]">
          <node package="${LIVE}" class="android.widget.ProgressBar" bounds="[500,1100][580,1180]"/>
        </node></node></hierarchy></window></display></displays>`;
      const cleared = yield* launched([loading, loading, loading, loading, home], {});
      assert.include(cleared.observation.visibleTexts, "Item list");
      const flat = `<hierarchy><node package="${LIVE}" bounds="[0,0][40,40]">
        <node package="${LIVE}" text="Item notes" bounds="[1,5][38,12]"/>
        <node package="${LIVE}" bounds="[0,0][40,40]"/></node></hierarchy>`;
      const ready = `<hierarchy><node package="${LIVE}" text="Item list" bounds="[1,5][38,12]"/></hierarchy>`;
      const revealed = yield* launched([flat, flat, flat, flat, ready], {}, flatCover);
      assert.include(revealed.observation.visibleTexts, "Item list");
      assert.strictEqual(revealed.calls.match(/screencap/g)?.length, 2);
      // A steady screen without the marker is still starting; the marker's screen ends the wait.
      const waited = yield* launched([modal, modal, modal, home], {
        readyMarker: { texts: ["Item list"] },
      });
      assert.isUndefined(waited.observation.starting);
      assert.include(waited.observation.visibleTexts, "Item list");
      const never = yield* launched([home], { readyMarker: { ids: ["ready-marker"] } });
      assert.include(
        never.observation.starting,
        'The app was still starting 1 s after launch: its readiness marker id ready-marker never appeared; the app showed: "Item list"',
      );

      // The modal's button is tapped once; then the screen under it shows.
      const tapped = yield* launched([modal, modal, modal, home], {
        setupSteps: [{ tap: { text: "Close modal" }, maxTries: 3 }],
      });
      assert.strictEqual(tapped.calls.match(/'input' 'tap'/g)?.length, 1, tapped.calls);
      assert.include(tapped.observation.visibleTexts, "Item list");
      const stubborn = yield* launched([modal], {
        setupSteps: [{ tap: { text: "Close modal" }, maxTries: 2 }],
      });
      assert.strictEqual(stubborn.calls.match(/'input' 'tap'/g)?.length, 2, stubborn.calls);
      assert.include(
        stubborn.observation.unsettled,
        'The setup step that taps "Close modal" still found it after 2 tries.',
      );

      // The modal appears a moment after the launch has settled: the step waits for it (#53).
      const lateDumps = [home, home, home, home, home, home, modal, home];
      const late = yield* launched(lateDumps, {
        setupSteps: [{ tap: { text: "Close modal" }, waitMs: 200 }],
      });
      assert.strictEqual(late.calls.match(/'input' 'tap'/g)?.length, 1, late.calls);
      assert.notInclude(late.observation.unsettled ?? "", "never saw it");
      // Read once, it is missed, and the read says what the screen showed instead.
      const hurried = yield* launched(lateDumps, {
        setupSteps: [{ tap: { text: "Close modal" }, waitMs: 0 }],
      });
      assert.isNull(hurried.calls.match(/'input' 'tap'/g));
      assert.match(
        hurried.observation.unsettled ?? "",
        /The setup step that taps "Close modal" never saw it within 0 s; the app showed: "[^"]+"/,
      );
    }).pipe(Effect.scoped),
  );

  it.live("signs in through the sign-in screen, typing only into a secure field (issue 13)", () =>
    Effect.gen(function* () {
      const node = (attrs: string, inner = "") =>
        `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" password="false" ${attrs}>${inner}</node>`;
      const screen = (...nodes: ReadonlyArray<string>) =>
        `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node('bounds="[0,0][1080,2400]"', nodes.join(""))}</hierarchy>`;
      // A field's text is what it holds, masked in a secure field, as uiautomator dumps it.
      const field = (id: string, secure: boolean, y: number, value: string) =>
        node(
          `resource-id="${id}" class="android.widget.EditText" clickable="true" password="${secure}" bounds="[40,${y}][1040,${y + 100}]"`,
        ).replace('text=""', `text="${value}"`);
      const text = (value: string, y: number) =>
        node(`class="android.widget.TextView" bounds="[40,${y}][1040,${y + 80}]"`).replace(
          'text=""',
          `text="${value}"`,
        );
      const signInScreen = (secure = true, error = false, username = "example-tester") =>
        screen(
          text("Sign in to Example", 100),
          field("sign-in-username", false, 300, username),
          field("sign-in-password", secure, 500, "•".repeat("example-phrase-1".length)),
          ...(error ? [text("Wrong username or password", 620)] : []),
          node(
            'resource-id="sign-in-submit" clickable="true" bounds="[40,700][1040,800]"',
            text("Sign in", 710),
          ),
        );
      const home = screen(text("Signed in", 100), text("Item list", 300));
      const signIn = {
        screen: {
          usernameField: { id: "sign-in-username" },
          secureField: { id: "sign-in-password" },
          submitButton: { id: "sign-in-submit" },
          signedIn: { texts: ["Signed in"] },
          failed: { texts: ["Wrong username or password"] },
        },
        credentials: testAccount("example-tester", "example-phrase-1"),
      };
      const signingIn = (dumps: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const adb = yield* fakeAdb(
            { uiautomator: dumps, "'input_method'": "mInputShown=false\n" },
            {},
            { settleIntervalMs: 1, settleTimeoutMs: 1_000, signInTimeoutMs: 50 },
          );
          yield* adb.session.launch({
            packageName: ANDROID_PRESET.packageName,
            launchUrl: null,
            signIn,
          });
          return {
            observation: yield* adb.session.inspect(inspectFor(homeLabel)),
            calls: adb.calls(),
          };
        });

      // Two more reads than before: each field is read back after typing.
      const signedIn = yield* signingIn([...Array.from({ length: 6 }, () => signInScreen()), home]);
      assert.isUndefined(signedIn.observation.setupBlocked);
      assert.isTrue(signedIn.observation.uiHierarchy.some((shown) => shown.text === "Signed in"));
      const typedUser = signedIn.calls.indexOf("'input' 'text' 'example-tester'");
      const typedPhrase = signedIn.calls.indexOf("'input' 'text' 'example-phrase-1'");
      const submitted = signedIn.calls.indexOf("'input' 'tap' '540' '750'");
      assert.isTrue(typedUser >= 0 && typedUser < typedPhrase && typedPhrase < submitted);

      const rejected = yield* signingIn([signInScreen(true, true)]);
      assert.include(rejected.observation.setupBlocked, "Sign-in failed");
      assert.include(rejected.observation.setupBlocked, "Wrong username or password");
      // The masked field's text would tell the password's length.
      assert.notInclude(rejected.observation.setupBlocked, "•");

      // A password field that would show what is typed into it gets nothing typed at all.
      const plain = yield* signingIn([signInScreen(false)]);
      assert.include(plain.observation.setupBlocked, "Sign-in failed");
      assert.notInclude(plain.calls, "'input' 'text'");

      // A dropped character is typed again, erased first and in short pieces, and then blocks
      // on why, not on the app; nothing is submitted.
      const dropped = signInScreen(true, false, "exmple-tester");
      const stillDropped = yield* signingIn([dropped]);
      assert.include(
        stillDropped.observation.setupBlocked,
        "Sign-in failed: the typed username didn't land in the username field id sign-in-username (adb input text dropped or changed characters), even when typed again more slowly",
      );
      assert.notInclude(stillDropped.observation.setupBlocked, "exmple-tester");
      assert.notInclude(stillDropped.observation.setupBlocked, "refused the account");
      assert.include(stillDropped.calls, "'input' 'keyevent' 'KEYCODE_MOVE_END'");
      assert.include(stillDropped.calls, `'input' 'keyevent' ${Array(13).fill("'67'").join(" ")}`);
      assert.include(stillDropped.calls, "'input' 'text' 'exam'");
      assert.notInclude(stillDropped.calls, "'input' 'tap' '540' '750'");

      // The same, when the second typing lands: the reads before the first typing stay dropped.
      const readsBeforeTyping = signedIn.calls
        .slice(0, typedUser)
        .split("\n")
        .filter((call) => call.includes("uiautomator")).length;
      const retried = yield* signingIn([
        ...Array.from({ length: readsBeforeTyping + 1 }, () => dropped),
        signInScreen(),
        signInScreen(),
        home,
      ]);
      assert.isUndefined(retried.observation.setupBlocked);
      assert.isTrue(retried.observation.uiHierarchy.some((shown) => shown.text === "Signed in"));
      assert.include(retried.calls, "'input' 'text' 'exam'");
    }).pipe(Effect.scoped),
  );

  // The same rules as iOS (docs/factory/e/platforms/mobile-verdicts.md), on real API 36 dumps.
  it.live(
    "judges only the screen a criterion names, never text a modal covers (issues 3-5, 11)",
    () =>
      Effect.gen(function* () {
        const judge = (
          dump: string,
          window: string,
          expectation: string,
          context?: MobileJudgingContext,
        ) =>
          Effect.gen(function* () {
            const { session } = yield* fakeAdb(
              { "'window'": window, uiautomator: dump },
              liveDevice,
              undefined,
              pixel8Screenshot,
            );
            const criterion = makeCriterion(
              "crit:android:screen",
              "android",
              "Screen",
              expectation,
            );
            const observation = yield* session.inspect(liveInspect(criterion));
            return AndroidVerifierPlugin.evaluateAndroidCriterionObservation(
              criterion,
              { ...observation, resumedActivity: `${LIVE}/.MainActivity` },
              context,
            );
          });
        const expectVerdict = function* (
          dump: string,
          window: string,
          expectation: string,
          verdict: "pass" | "fail" | "blocked",
          said?: string,
          context?: MobileJudgingContext,
        ) {
          const result = yield* judge(dump, window, expectation, context);
          assert.strictEqual(result.verdict, verdict, `${expectation}: ${result.observedSummary}`);
          if (said !== undefined)
            assert.include(
              result.observedSummary,
              said,
              `${expectation}: ${result.observedSummary}`,
            );
        };
        const home = fixture("api36-home.windows.xml");
        const modal = fixture("api36-modal.windows.xml");
        const screens = {
          home: { texts: ["Item list"] },
          settings: { ids: ["settings-screen"] },
        };

        // Issue 3: the screen a criterion names must be the one in front.
        yield* expectVerdict(
          home,
          liveFocus(),
          'The home screen shows "Item list"',
          "pass",
          undefined,
          { screens },
        );
        yield* expectVerdict(
          home,
          liveFocus(),
          'The settings screen shows "Item list"',
          "blocked",
          'The settings screen was not reached; the app showed: "Item list", "Item number 1"',
          { screens },
        );
        yield* expectVerdict(
          modal,
          liveFocus("508cdc4"),
          'The home screen shows "Item list"',
          "blocked",
          'The home screen was not reached; the app showed: "Modal content"',
          { screens },
        );
        yield* expectVerdict(
          home,
          liveFocus(),
          'Shows "Nonexistent heading"',
          "fail",
          'expected text "Nonexistent heading" was not visible. The app showed: "Item list", "Item number 1"',
        );

        // Issue 5: what a modal window covers is not checked, as on iOS.
        yield* expectVerdict(
          modal,
          liveFocus("508cdc4"),
          'Shows "Behind the modal"',
          "blocked",
          "modal window",
        );
        yield* expectVerdict(modal, liveFocus("508cdc4"), 'Shows "Modal content"', "pass");

        // Issue 11: an interstitial in front is named, not judged as the screen under it.
        yield* expectVerdict(
          home.replaceAll('text="Item list"', 'text="A new version is available"'),
          liveFocus(),
          'Shows "Item list"',
          "blocked",
          'The app showed an update prompt ("A new version is available"',
        );

        // From a real capture: a same-window cover's container is hoisted out of the tree, and
        // only drawing-order says it lies over the home screen and its tab bar.
        const cover = fixture("api36-cover.windows.xml");
        yield* expectVerdict(cover, liveFocus(), 'Shows "Update required"', "pass");
        for (const covered of ['Shows "Item list"', 'Shows "home"'])
          yield* expectVerdict(cover, liveFocus(), covered, "blocked");
        yield* expectVerdict(
          cover,
          liveFocus(),
          'The home screen shows "Item list"',
          "blocked",
          'The app showed an update prompt ("Update required"',
          { screens },
        );

        // A2, from a real capture: the app's own "isn't responding" dialog fails it, as a crash does.
        yield* expectVerdict(
          fixture("api36-anr.windows.xml"),
          fixture("api36-dumpsys-window-anr.txt"),
          'Shows "Item list"',
          "fail",
          'the system showed "Application Not Responding: dev.anduril.livefixture" in front of the app',
        );

        // Issue 4: a screen with no text yet is the app still starting, and says so.
        yield* expectVerdict(
          home
            .replace(/ text="[^"]+"/g, ' text=""')
            .replace(/ content-desc="[^"]+"/g, ' content-desc=""'),
          liveFocus(),
          'Shows "Item list"',
          "blocked",
          "The app was still starting",
        );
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

  it.effect("signs in with the bound account, stores none of it, and names a sign-in wall", () => {
    const text = (value: string, y: number, attrs = "") =>
      `<node index="0" text="${value}" resource-id="" class="android.widget.TextView" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" ${attrs} bounds="[40,${y}][1040,${y + 80}]" />`;
    const dump = (...nodes: ReadonlyArray<string>) =>
      `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.mobileapp" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">${nodes.join("")}</node></hierarchy>`;
    const signInDump = dump(
      text("Sign in to Example", 100),
      text("", 300, 'password="true" resource-id="sign-in-password"'),
    );
    const account = testAccount("example-tester", "example-phrase-1");
    const verifyWith = (
      preset: Partial<AndroidVerifierPresetConfig>,
      secrets: Readonly<Record<string, string>>,
      screen: string,
      expectation: string,
      extra: Partial<AndroidEmulatorObservation> = {},
    ) => {
      const fakeB2 = makeFakeB2Layer();
      const parsed = parseUiAutomatorDump(screen, { width: 1080, height: 2400 });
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
          visibleTexts: parsed.nodes.flatMap((node) => (node.text ? [node.text] : [])),
          uiHierarchy: parsed.nodes,
          backNavigation: null,
          crashReports: [],
          logcatErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES,
          assertionsExecuted: 1,
          ...extra,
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
        const criterion = makeCriterion("crit:android:signin", "android", "Home", expectation);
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
          preset: {
            ...ANDROID_PRESET,
            launchUrl: undefined,
            screens: { home: { texts: ["Item list"] } },
            ...preset,
          } as AndroidVerifierPresetConfig,
          secrets,
        });
        const stored: Array<string> = [JSON.stringify(output)];
        for (const artifact of fakeB2.handles.artifacts.snapshot())
          stored.push(
            new TextDecoder().decode(
              (yield* artifactStore.readBytes(artifact.artifactId, OWNER)).bytes,
            ),
          );
        const launch = fakeEmu.stats().launches[0] as
          | { readonly launchUrl: string | null; readonly signIn?: { credentials: unknown } }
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
    } as unknown as Partial<AndroidVerifierPresetConfig>;
    const bound = Object.fromEntries([
      ["SIGN_IN_USERNAME", account.username],
      ["SIGN_IN_PASSWORD", account.password],
    ]);

    return Effect.gen(function* () {
      // An app that echoes the account into its tree: none of it is stored.
      const signedIn = yield* verifyWith(
        signInPreset,
        bound,
        dump(
          text("Signed in", 100),
          text("Item list", 200),
          text(`Hello ${account.username}`, 300),
          text(account.password, 400, 'password="true"'),
        ),
        'The home screen shows "Signed in"',
      );
      assert.strictEqual(signedIn.observation?.verdict, "pass");
      assert.deepStrictEqual(signedIn.launch?.signIn?.credentials, account);
      assert.notInclude(signedIn.stored, account.username);
      assert.notInclude(signedIn.stored, account.password);

      const refused = yield* verifyWith(signInPreset, bound, signInDump, 'Shows "Signed in"', {
        setupBlocked: `Sign-in failed: the app showed: "${account.username}", "Wrong username or password". So nothing was checked.`,
      });
      assert.strictEqual(refused.observation?.verdict, "blocked");
      assert.strictEqual(refused.observation?.blockedCause, "no_check_executed");
      assert.include(refused.observation?.observed, "Wrong username or password");
      assert.notInclude(refused.stored, account.username);

      const wall = yield* verifyWith({}, {}, signInDump, 'The home screen shows "Item list"');
      assert.strictEqual(wall.observation?.verdict, "blocked");
      assert.include(wall.observation?.observed, "A sign-in screen is in the way");

      const token = "example session/1";
      const session = yield* verifyWith(
        {
          appLinkSchemes: [TrimmedNonEmptyString.make("mobileapp")],
          session: {
            binding: TrimmedNonEmptyString.make("SESSION_TOKEN"),
            launchUrl: "mobileapp://account?session={token}",
          },
        },
        Object.fromEntries([["SESSION_TOKEN", token]]),
        dump(text("Signed in", 100), text("Item list", 200)),
        'The home screen shows "Signed in"',
      );
      assert.strictEqual(session.observation?.verdict, "pass");
      assert.strictEqual(
        session.launch?.launchUrl,
        `mobileapp://account?session=${encodeURIComponent(token)}`,
      );
      assert.notInclude(session.stored, encodeURIComponent(token));

      // A short password inside a preset id: the id stays whole, the screen's copy does not.
      const shortSecret = yield* verifyWith(
        {
          ...signInPreset,
          signIn: { ...signInPreset.signIn!, usernameField: { id: "email-input" } },
        },
        { ...bound, SIGN_IN_PASSWORD: "input" },
        signInDump,
        'Shows "Signed in"',
        {
          setupBlocked:
            'Sign-in failed: the username field id email-input was not on screen; the app showed: "input". So nothing was checked.',
        },
      );
      assert.include(
        shortSecret.observation?.observed,
        'the username field id email-input was not on screen; the app showed: "[redacted]".',
      );
      assert.include(
        shortSecret.observation?.observed,
        "SIGN_IN_PASSWORD is shorter than 6 characters",
      );
    });
  });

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

// Dark on top and white below, with no text in either region.
const flatCover = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAALklEQVR4nO3NMQEAAAgDoIWwf1WNsUMoQKYkYrFYLBaLxY/iLRGLxWKxWCx+FB9mLxK34RnkogAAAABJRU5ErkJggg==",
  "base64",
);

// AND-2: contract-shaped dumps. Bridges report no hit-test, so text under a later view that may be
// opaque is undecided, never displayed.
it("never reads text under the app's own later overlay as displayed (AND-2)", () => {
  const PKG = "com.example.mobileapp";
  const node = (text: string, bounds: string, children = "") =>
    `<node index="0" text="${text}" resource-id="" class="android.widget.${children ? "FrameLayout" : "TextView"}" package="${PKG}" content-desc="" clickable="false" enabled="true" bounds="${bounds}"${children ? `>${children}</node>` : " />"}`;
  let screenshotPng: Uint8Array | undefined;
  const evaluate = (expectation: string, ...nodes: ReadonlyArray<string>) => {
    const { nodes: uiHierarchy } = parseUiAutomatorDump(
      `<hierarchy rotation="0">${node("", "[0,0][1080,2400]", nodes.join(""))}</hierarchy>`,
      { width: 1080, height: 2400 },
      PKG,
      { screenshotPng },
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
  // E1: a later view whose edge only cuts through the text covers it too.
  const cut = evaluate(
    'Displays "Order placed"',
    order,
    node("", "[0,640][1080,2400]", node("Payment failed", "[0,1100][1080,1200]")),
  );
  assert.strictEqual(cut.verdict, "blocked", cut.observedSummary);
  assert.include(cut.observedSummary, "under another view");
  // E4: a later view the size of the screen covers even with nothing in it, once content is drawn
  // after it, as uiautomator hoists a cover's children beside it.
  const hoisted = evaluate(
    'Displays "Order placed"',
    order,
    node("", "[0,0][1080,2400]"),
    node("Update required", "[0,1100][1080,1200]"),
  );
  assert.strictEqual(hoisted.verdict, "blocked", hoisted.observedSummary);
  const checkCover = (view: string) => evaluate('Displays "Order placed"', order, view);
  const spinner = (bounds: string) => node("", bounds).replace("TextView", "ProgressBar");
  const whole = (child = "") => node("", "[0,0][1080,2400]", child);
  const small = spinner("[500,1100][580,1180]");
  const loading = checkCover(whole(small));
  assert.strictEqual(loading.verdict, "blocked");
  assert.include(loading.observedSummary, "The screen is covered by a loading view");
  for (const view of [
    small,
    node("", "[0,1000][1080,1200]", small),
    node("", "[0,0][1080,150]", spinner("[500,20][580,100]")),
    whole(spinner("[500,2500][580,2580]")),
  ])
    assert.strictEqual(checkCover(view).verdict, "pass");
  screenshotPng = new Uint8Array(8);
  assert.strictEqual(checkCover(whole()).verdict, "pass");
  screenshotPng = flatCover;
  assert.strictEqual(checkCover(whole()).verdict, "blocked");
  screenshotPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAAN0lEQVR4nO3NCREAIAgAMEJo/6gYwofj3AosRpEQi8WP4rlH3CC+RywWn4uziFgsFovFYvFH8QJazxOz9AiXZAAAAABJRU5ErkJggg==",
    "base64",
  );
  assert.strictEqual(checkCover(whole()).verdict, "pass");
  screenshotPng = undefined;
  // Drawn last, with nothing after it, it is a host such as React Native apps leave above their
  // screens, and covers nothing (#51).
  assert.strictEqual(
    evaluate(
      'Displays "Order placed"',
      order,
      node("", "[0,0][1080,2400]", node("", "[0,0][10,10]")),
    ).verdict,
    "pass",
  );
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
    focusedWindowType: string | null = "BASE_APPLICATION",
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
        focusedWindowType,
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
  // A toast is in no dump, so a passing absence never claims there was none (F9).
  assert.include(
    evaluate(absent, [screen(heading)]).observedSummary,
    `Toasts never appear in Android's screen reader output, so this does not show that no toast said "Error".`,
  );
  assert.notInclude(evaluate(shows, [screen(heading)]).observedSummary, "Toasts");
  // An unread window type may hide a dialog, under which the dump holds nothing (F3, F13).
  const focus = { before: `${PKG}/.MainActivity`, after: `${PKG}/.MainActivity` };
  assert.strictEqual(evaluate(shows, [screen(heading)], focus, null).verdict, "pass");
  const unknownWindow = evaluate(absent, [screen(heading)], focus, null);
  assert.strictEqual(unknownWindow.verdict, "blocked", unknownWindow.observedSummary);
  assert.include(unknownWindow.observedSummary, "Which kind of window had focus could not be read");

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

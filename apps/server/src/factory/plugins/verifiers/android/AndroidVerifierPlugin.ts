// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads git HEAD for target build verification without hardcoding host paths.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 digests for .apk builds and verification artifacts.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads built .apk binary to verify deterministic build identity.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins relative paths inside the target repo portably.
import * as NodePath from "node:path";

import {
  TrimmedNonEmptyString,
  type AndroidVerifierPresetConfig,
  type ArtifactBinding,
  type ArtifactId,
  type BlockedCause,
  type CriterionSpec,
  type PluginManifest,
  type VerifierCriterionObservation,
  type VerifierRunInput,
  type VerifierRunOutput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ArtifactStorePort, type ArtifactStoreError } from "../../../b2/ports/ArtifactStorePort.ts";
import { VerdictPort, type VerdictPortError } from "../../../b2/ports/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import {
  AndroidEmulatorDriver,
  type AndroidBackNavigationMode,
  type AndroidEmulatorObservation,
  validateAndroidLaunchUrl,
} from "./AndroidEmulatorDriver.ts";
import {
  ANDROID_VERIFIER_MANIFEST,
  ANDROID_VERIFIER_PLUGIN_NAME,
  ANDROID_VERIFIER_PLUGIN_VERSION,
} from "./manifest.ts";

export class AndroidVerifierError extends Schema.TaggedError<AndroidVerifierError>()(
  "AndroidVerifierError",
  {
    reason: Schema.Literals(["invalid_preset", "target_inspection_failed", "port_error"]),
    message: Schema.String,
  },
) {}

export interface AndroidApkTargetIdentity {
  readonly headRevision: string;
  readonly buildId: string;
  readonly apkPath: string;
  readonly packageName: string;
  readonly binaryKind: "android_emulator_apk";
  readonly platform: "android";
}

/**
 * Inspects the local Android `.apk` build artifact and git `HEAD` before running emulator checks.
 */
export class AndroidApkTargetInspector extends Context.Service<
  AndroidApkTargetInspector,
  {
    readonly inspectTarget: (input: {
      readonly repoPath: string;
      readonly preset: AndroidVerifierPresetConfig;
    }) => Effect.Effect<AndroidApkTargetIdentity, AndroidVerifierError>;
  }
>()("t3/factory/plugins/verifiers/android/AndroidVerifierPlugin/AndroidApkTargetInspector") {}

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256Text = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const AndroidHierarchyArtifactPayload = Schema.Struct({
  platform: Schema.Literal("android"),
  binaryKind: Schema.Literal("android_emulator_apk"),
  buildId: Schema.String,
  headRevision: Schema.String,
  packageName: Schema.String,
  emulatorSerial: Schema.String,
  driverKind: Schema.Literals(["adb", "agent_device"]),
  resumedActivity: Schema.String,
  activityStack: Schema.Array(Schema.String),
  launchUrl: Schema.NullOr(Schema.String),
  visibleTexts: Schema.Array(Schema.String),
  backNavigation: Schema.NullOr(
    Schema.Struct({
      mode: Schema.Literals(["hardware_key", "gesture"]),
      fromActivity: Schema.String,
      toActivity: Schema.String,
      stackDepthBefore: Schema.Number,
      stackDepthAfter: Schema.Number,
      poppedActivity: Schema.Boolean,
    }),
  ),
  nodes: Schema.Array(
    Schema.Struct({
      className: Schema.String,
      text: Schema.String,
      contentDesc: Schema.optional(Schema.String),
      resourceId: Schema.optional(Schema.String),
      clickable: Schema.Boolean,
      enabled: Schema.Boolean,
      visible: Schema.Boolean,
    }),
  ),
});
const encodeAndroidHierarchyJson = Schema.encodeSync(
  Schema.fromJsonString(AndroidHierarchyArtifactPayload),
);

const AndroidCrashArtifactPayload = Schema.Struct({
  platform: Schema.Literal("android"),
  binaryKind: Schema.Literal("android_emulator_apk"),
  emulatorSerial: Schema.String,
  packageName: Schema.String,
  crashReports: Schema.Array(Schema.String),
  logcatErrors: Schema.Array(Schema.String),
  layoutIssues: Schema.Array(Schema.String),
});
const encodeAndroidCrashJson = Schema.encodeSync(
  Schema.fromJsonString(AndroidCrashArtifactPayload),
);

const execGitHead = (repoPath: string): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      ["rev-parse", "HEAD"],
      { cwd: repoPath, timeout: 10_000 },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });

/**
 * Computes a deterministic `android-apk-build:<24-hex>` digest from a local `.apk` artifact.
 */
export const computeAndroidApkBuildIdentity = (
  apkPath: string,
  packageName: string,
): {
  readonly buildId: string;
  readonly packageName: string;
} => {
  if (!NodeFS.existsSync(apkPath)) {
    throw new Error(`Missing Android APK at ${apkPath}.`);
  }
  const bytes = NodeFS.readFileSync(apkPath);
  const hash = NodeCrypto.createHash("sha256");
  hash.update(packageName);
  hash.update(bytes);
  return {
    buildId: `android-apk-build:${hash.digest("hex").slice(0, 24)}`,
    packageName,
  };
};

export const layerLiveAndroidApkTargetInspector: Layer.Layer<AndroidApkTargetInspector> =
  Layer.succeed(AndroidApkTargetInspector, {
    inspectTarget: Effect.fn("AndroidApkTargetInspector.live.inspectTarget")(function* ({
      repoPath,
      preset,
    }) {
      const headRevision = yield* Effect.tryPromise({
        try: () => execGitHead(repoPath),
        catch: (cause) =>
          new AndroidVerifierError({
            reason: "target_inspection_failed",
            message: `Failed to read git HEAD in ${repoPath}: ${String(cause)}`,
          }),
      });
      const resolvedApkPath =
        preset.apkPath !== undefined
          ? NodePath.isAbsolute(preset.apkPath)
            ? preset.apkPath
            : NodePath.join(repoPath, preset.apkPath)
          : NodePath.join(repoPath, "android/app/build/outputs/apk/release/app-release.apk");
      const computed = yield* Effect.try({
        try: () => computeAndroidApkBuildIdentity(resolvedApkPath, preset.packageName),
        catch: (cause) =>
          new AndroidVerifierError({
            reason: "target_inspection_failed",
            message: `Failed to inspect Android .apk build: ${String(cause)}`,
          }),
      });
      return {
        headRevision,
        buildId: computed.buildId,
        apkPath: resolvedApkPath,
        packageName: computed.packageName,
        binaryKind: "android_emulator_apk" as const,
        platform: "android" as const,
      };
    }),
  });

export const layerFakeAndroidApkTargetInspector = (
  inspect: (input: {
    readonly repoPath: string;
    readonly preset: AndroidVerifierPresetConfig;
  }) => AndroidApkTargetIdentity | Effect.Effect<AndroidApkTargetIdentity, AndroidVerifierError>,
): Layer.Layer<AndroidApkTargetInspector> =>
  Layer.succeed(AndroidApkTargetInspector, {
    inspectTarget: Effect.fn("AndroidApkTargetInspector.fake.inspectTarget")(function* (input) {
      const result = inspect(input);
      if (Effect.isEffect(result)) {
        return yield* result;
      }
      return result;
    }),
  });

export interface AndroidCriterionEvaluationResult {
  readonly verdict: "pass" | "fail" | "blocked";
  readonly executed: boolean;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause: BlockedCause | null;
}

export type AndroidCriterionEvaluator = (
  criterion: CriterionSpec,
  observation: AndroidEmulatorObservation,
) => AndroidCriterionEvaluationResult;

const extractQuotedTokens = (text: string): ReadonlyArray<string> => {
  const matches = [...text.matchAll(/'([^']+)'|"([^"]+)"/g)];
  return matches.map((m) => (m[1] ?? m[2] ?? "").trim()).filter((token) => token.length > 0);
};

/** Detects whether a criterion requires an Android-only hardware or gesture Back navigation check. */
export const detectAndroidBackNavigationRequirement = (
  criterion: CriterionSpec,
): { readonly required: boolean; readonly mode: AndroidBackNavigationMode } => {
  const text = `${criterion.title} ${criterion.expectationText}`.toLowerCase();
  const required =
    text.includes("back navigation") ||
    text.includes("hardware back") ||
    text.includes("gesture back") ||
    text.includes("android back") ||
    text.includes("keycode_back");
  const mode: AndroidBackNavigationMode = text.includes("gesture") ? "gesture" : "hardware_key";
  return { required, mode };
};

/**
 * Deterministic evaluator for an Android Emulator criterion against observed UI hierarchy,
 * activity stack, Android-only Back navigation outcome, crash reports, and logcat errors.
 */
export const evaluateAndroidCriterionObservation: AndroidCriterionEvaluator = (
  criterion,
  observation,
) => {
  const assertionsExecuted = observation.assertionsExecuted ?? 0;
  if (assertionsExecuted <= 0) {
    return {
      verdict: "blocked",
      executed: false,
      expectedSummary: criterion.expectationText,
      observedSummary: "Zero Android Emulator assertions were executed for this criterion.",
      blockedCause: "no_check_executed",
    };
  }

  const failures: Array<string> = [];
  if (observation.crashReports.length > 0) {
    failures.push(`crash reports: ${observation.crashReports.join("; ")}`);
  }
  if (observation.logcatErrors.length > 0) {
    failures.push(`logcat errors: ${observation.logcatErrors.join("; ")}`);
  }
  if (observation.layoutIssues.length > 0) {
    failures.push(`layout issues: ${observation.layoutIssues.join("; ")}`);
  }

  const backRequirement = detectAndroidBackNavigationRequirement(criterion);
  if (backRequirement.required) {
    if (observation.backNavigation === null) {
      failures.push("required Android Back navigation action was not executed");
    } else if (!observation.backNavigation.poppedActivity) {
      failures.push(
        `Android ${observation.backNavigation.mode} Back navigation did not pop activity "${observation.backNavigation.fromActivity}"`,
      );
    }
  }

  const visibleUiTexts = observation.uiHierarchy
    .filter((node) => node.visible)
    .map((node) => `${node.text}${node.contentDesc ? ` ${node.contentDesc}` : ""}`);
  const combinedObserved = [
    observation.resumedActivity,
    ...observation.activityStack,
    ...observation.visibleTexts,
    ...visibleUiTexts,
  ].join(" ");

  const lowerExpectation = criterion.expectationText.toLowerCase();
  const quotedTokens = extractQuotedTokens(criterion.expectationText);
  const forbidsQuoted =
    lowerExpectation.includes("must not contain") ||
    lowerExpectation.includes("does not show") ||
    lowerExpectation.includes("no longer displays");

  for (const token of quotedTokens) {
    const present = combinedObserved.includes(token);
    if (forbidsQuoted && present) {
      failures.push(`forbidden label/text "${token}" was still visible`);
    } else if (!forbidsQuoted && !present) {
      failures.push(
        `expected label/text "${token}" not found on activity "${observation.resumedActivity}"`,
      );
    }
  }

  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed Android Emulator failure on ${observation.packageName} (${observation.emulatorSerial}): ${failures.join(" | ")}.`,
      blockedCause: null,
    };
  }

  const backNote =
    observation.backNavigation !== null
      ? `, back=${observation.backNavigation.mode}(${observation.backNavigation.fromActivity}->${observation.backNavigation.toActivity})`
      : "";
  return {
    verdict: "pass",
    executed: true,
    expectedSummary: criterion.expectationText,
    observedSummary: `Verified on android_emulator_apk ${observation.packageName} (${observation.emulatorSerial}, activity="${observation.resumedActivity}"${backNote}, 0 crashes/logcat/layout issues).`,
    blockedCause: null,
  };
};

export interface VerifyAndroidRunInput extends VerifierRunInput {
  readonly evaluator?: AndroidCriterionEvaluator;
}

/**
 * Milestone E (`E-4`) Independent Android Emulator Verifier Plugin (`factory.verifier.android`).
 * Verifies `.apk` buildId & `headRevision`, evaluates only `android` criteria with Back navigation
 * checks, and binds full 8-field `platform: "android"` artifacts via `ArtifactStorePort` & `VerdictPort`.
 */
export class AndroidVerifierPlugin extends Context.Service<
  AndroidVerifierPlugin,
  {
    readonly manifest: PluginManifest;
    readonly verify: (
      input: VerifyAndroidRunInput,
    ) => Effect.Effect<VerifierRunOutput, AndroidVerifierError>;
  }
>()("t3/factory/plugins/verifiers/android/AndroidVerifierPlugin") {}

const mapPortError = (err: ArtifactStoreError | VerdictPortError) =>
  new AndroidVerifierError({
    reason: "port_error",
    message: err.message,
  });

const make = Effect.gen(function* () {
  const artifactStore = yield* ArtifactStorePort;
  const verdictPort = yield* VerdictPort;
  const emulatorDriver = yield* AndroidEmulatorDriver;
  const targetInspector = yield* AndroidApkTargetInspector;

  const submitBlockedForAll = Effect.fn("AndroidVerifierPlugin.submitBlockedForAll")(function* (
    input: VerifyAndroidRunInput,
    criteria: ReadonlyArray<CriterionSpec>,
    cause: BlockedCause,
    observedSummary: string,
    recordedAtMs: number,
  ) {
    const observations: Array<VerifierCriterionObservation> = [];
    for (const criterion of criteria) {
      yield* verdictPort
        .submit({
          criterionId: criterion.criterionId,
          requestId: input.requestId,
          runId: input.runId,
          attemptId: input.attemptId,
          intentRevision: input.intentRevision,
          pluginName: ANDROID_VERIFIER_PLUGIN_NAME,
          pluginVersion: ANDROID_VERIFIER_PLUGIN_VERSION,
          verdict: "blocked",
          executed: false,
          expectedSummary: criterion.expectationText,
          observedSummary,
          blockedCause: cause,
          artifactIds: [],
          recordedAtMs,
        })
        .pipe(Effect.mapError(mapPortError));
      observations.push({
        criterionId: criterion.criterionId,
        expected: criterion.expectationText,
        observed: observedSummary,
        verdict: "blocked",
        executed: false,
        blockedCause: cause,
        artifactIds: [],
      });
    }
    return {
      pluginName: ANDROID_VERIFIER_PLUGIN_NAME,
      pluginVersion: ANDROID_VERIFIER_PLUGIN_VERSION,
      platform: "android" as const,
      headRevision: input.headRevision,
      buildId: input.buildId,
      templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
      observations,
      recordedAtMs,
    } satisfies VerifierRunOutput;
  });

  const verify = Effect.fn("AndroidVerifierPlugin.verify")(function* (
    input: VerifyAndroidRunInput,
  ) {
    if (input.preset.platform !== "android") {
      return yield* new AndroidVerifierError({
        reason: "invalid_preset",
        message: `AndroidVerifierPlugin requires an android preset, received platform "${input.preset.platform}".`,
      });
    }
    const preset = input.preset;
    const androidCriteria = input.criteria.filter((criterion) => criterion.platform === "android");
    const recordedAtMs = yield* Clock.currentTimeMillis;

    // 1. Validate optional deep-link launchUrl against configured appLinkSchemes.
    const launchUrlExit = yield* Effect.result(
      validateAndroidLaunchUrl(preset.launchUrl, preset.appLinkSchemes),
    );
    if (launchUrlExit._tag === "Failure") {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "driver_unavailable",
        `Invalid Android launchUrl scheme: ${launchUrlExit.failure.message}`,
        recordedAtMs,
      );
    }
    const validatedLaunchUrl = launchUrlExit.success;

    // 2. Verify target git headRevision and .apk buildId before running any check.
    const actualTarget = yield* targetInspector.inspectTarget({
      repoPath: input.repoPath,
      preset,
    });
    if (actualTarget.headRevision !== input.headRevision) {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "head_mismatch",
        `Target git head mismatch: expected ${input.headRevision}, observed ${actualTarget.headRevision}.`,
        recordedAtMs,
      );
    }
    if (actualTarget.buildId !== input.buildId) {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "build_mismatch",
        `Target Android .apk buildId mismatch: expected ${input.buildId}, observed ${actualTarget.buildId}.`,
        recordedAtMs,
      );
    }

    // 3. Open Android emulator session, reset/install .apk, and launch.
    const sessionExit = yield* Effect.result(
      emulatorDriver.openSession({
        preset,
        timeoutMs: preset.timeoutMs ?? 60_000,
      }),
    );
    if (sessionExit._tag === "Failure") {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "driver_unavailable",
        `Android Emulator failed to open: ${sessionExit.failure.message}`,
        recordedAtMs,
      );
    }
    const session = sessionExit.success;

    return yield* Effect.gen(function* () {
      const resetExit = yield* Effect.result(
        session.resetAndInstall({
          apkPath: actualTarget.apkPath,
          packageName: preset.packageName,
          resetMode: preset.resetMode ?? "uninstall_reinstall",
        }),
      );
      if (resetExit._tag === "Failure") {
        return yield* submitBlockedForAll(
          input,
          androidCriteria,
          "driver_unavailable",
          `Android Emulator reset/install failed: ${resetExit.failure.message}`,
          recordedAtMs,
        );
      }

      const launchExit = yield* Effect.result(
        session.launch({
          packageName: preset.packageName,
          launchUrl: validatedLaunchUrl,
        }),
      );
      if (launchExit._tag === "Failure") {
        return yield* submitBlockedForAll(
          input,
          androidCriteria,
          "driver_unavailable",
          `Android app launch failed for ${preset.packageName}: ${launchExit.failure.message}`,
          recordedAtMs,
        );
      }

      const evaluator = input.evaluator ?? evaluateAndroidCriterionObservation;
      const observations: Array<VerifierCriterionObservation> = [];
      let callIndex = 0;

      for (const criterion of androidCriteria) {
        const backReq = detectAndroidBackNavigationRequirement(criterion);
        const inspectExit = yield* Effect.result(
          session.inspect({
            criterion,
            packageName: preset.packageName,
            launchUrl: validatedLaunchUrl,
            login: preset.login,
            requiresBackNavigationCheck: backReq.required,
            backNavigationMode: backReq.mode,
          }),
        );
        if (inspectExit._tag === "Failure") {
          const observed = `Android Emulator inspection failed: ${inspectExit.failure.message}`;
          yield* verdictPort
            .submit({
              criterionId: criterion.criterionId,
              requestId: input.requestId,
              runId: input.runId,
              attemptId: input.attemptId,
              intentRevision: input.intentRevision,
              pluginName: ANDROID_VERIFIER_PLUGIN_NAME,
              pluginVersion: ANDROID_VERIFIER_PLUGIN_VERSION,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: observed,
              blockedCause: "driver_unavailable",
              artifactIds: [],
              recordedAtMs,
            })
            .pipe(Effect.mapError(mapPortError));
          observations.push({
            criterionId: criterion.criterionId,
            expected: criterion.expectationText,
            observed,
            verdict: "blocked",
            executed: false,
            blockedCause: "driver_unavailable",
            artifactIds: [],
          });
          continue;
        }

        const emuObs = inspectExit.success;
        const evaluation = evaluator(criterion, emuObs);
        const artifactIds: Array<ArtifactId> = [];

        const recordProof = Effect.fn("AndroidVerifierPlugin.recordProof")(function* (
          kind: "screenshot" | "accessibility_tree" | "crash_log",
          mimeType: string,
          bytes: Uint8Array,
        ) {
          callIndex += 1;
          const toolCallId = TrimmedNonEmptyString.make(
            `android-verifier:${sha256Text(`${input.runId}:${input.attemptId}:${criterion.criterionId}:${kind}:${callIndex}`).slice(0, 16)}`,
          );
          const binding: ArtifactBinding = {
            buildId: input.buildId,
            headRevision: input.headRevision,
            attemptId: input.attemptId,
            criterionId: criterion.criterionId,
            toolCallId,
            contentSha256: sha256Hex(bytes),
            intentRevision: input.intentRevision,
            viewers: input.viewers,
          };
          const artifact = yield* artifactStore
            .record({
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              kind,
              mimeType,
              binding,
              bytes,
              recordedAtMs,
            })
            .pipe(Effect.mapError(mapPortError));
          artifactIds.push(artifact.artifactId);
        });

        if (evaluation.executed) {
          yield* recordProof("screenshot", "image/png", emuObs.screenshotPng);
          const hierarchyJson = encodeAndroidHierarchyJson({
            platform: "android",
            binaryKind: "android_emulator_apk",
            buildId: actualTarget.buildId,
            headRevision: actualTarget.headRevision,
            packageName: emuObs.packageName,
            emulatorSerial: emuObs.emulatorSerial,
            driverKind: emuObs.driverKind,
            resumedActivity: emuObs.resumedActivity,
            activityStack: [...emuObs.activityStack],
            launchUrl: emuObs.launchUrl,
            visibleTexts: [...emuObs.visibleTexts],
            backNavigation: emuObs.backNavigation,
            nodes: emuObs.uiHierarchy.map((node) => ({
              className: node.className,
              text: node.text,
              ...(node.contentDesc !== undefined ? { contentDesc: node.contentDesc } : {}),
              ...(node.resourceId !== undefined ? { resourceId: node.resourceId } : {}),
              clickable: node.clickable,
              enabled: node.enabled,
              visible: node.visible,
            })),
          });
          yield* recordProof("accessibility_tree", "application/json", textBytes(hierarchyJson));
          const crashJson = encodeAndroidCrashJson({
            platform: "android",
            binaryKind: "android_emulator_apk",
            emulatorSerial: emuObs.emulatorSerial,
            packageName: emuObs.packageName,
            crashReports: [...emuObs.crashReports],
            logcatErrors: [...emuObs.logcatErrors],
            layoutIssues: [...emuObs.layoutIssues],
          });
          yield* recordProof("crash_log", "application/json", textBytes(crashJson));
        }

        const finalVerdict = !evaluation.executed
          ? ("blocked" as const)
          : evaluation.verdict === "pass" && artifactIds.length === 0
            ? ("blocked" as const)
            : evaluation.verdict;
        const finalBlockedCause: BlockedCause | null =
          finalVerdict === "blocked"
            ? (evaluation.blockedCause ??
              (!evaluation.executed ? "no_check_executed" : "missing_artifact"))
            : null;

        yield* verdictPort
          .submit({
            criterionId: criterion.criterionId,
            requestId: input.requestId,
            runId: input.runId,
            attemptId: input.attemptId,
            intentRevision: input.intentRevision,
            pluginName: ANDROID_VERIFIER_PLUGIN_NAME,
            pluginVersion: ANDROID_VERIFIER_PLUGIN_VERSION,
            verdict: finalVerdict,
            executed: evaluation.executed,
            expectedSummary: evaluation.expectedSummary,
            observedSummary: evaluation.observedSummary,
            blockedCause: finalBlockedCause,
            artifactIds,
            recordedAtMs,
          })
          .pipe(Effect.mapError(mapPortError));

        observations.push({
          criterionId: criterion.criterionId,
          expected: evaluation.expectedSummary,
          observed: evaluation.observedSummary,
          verdict: finalVerdict,
          executed: evaluation.executed,
          blockedCause: finalBlockedCause,
          artifactIds,
        });
      }

      return {
        pluginName: ANDROID_VERIFIER_PLUGIN_NAME,
        pluginVersion: ANDROID_VERIFIER_PLUGIN_VERSION,
        platform: "android" as const,
        headRevision: input.headRevision,
        buildId: input.buildId,
        templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
        observations,
        recordedAtMs,
      } satisfies VerifierRunOutput;
    }).pipe(Effect.ensuring(session.close()));
  });

  return AndroidVerifierPlugin.of({
    manifest: ANDROID_VERIFIER_MANIFEST,
    verify,
  });
});

/** Live `AndroidVerifierPlugin` Effect Layer for Milestone E Wave 2 wiring. */
export const layer: Layer.Layer<
  AndroidVerifierPlugin,
  never,
  ArtifactStorePort | VerdictPort | AndroidEmulatorDriver | AndroidApkTargetInspector
> = Layer.effect(AndroidVerifierPlugin, make);

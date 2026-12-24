import { resolveGit, gitEnvironment } from "../../../verification/TrustedTools.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads git HEAD for target build verification without hardcoding host paths.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 digests for .apk builds and verification artifacts.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads built .apk binary to verify deterministic build identity.
import * as NodeFS from "node:fs";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ArtifactBinding,
  ArtifactId,
  BlockedCause,
  CriterionSpec,
} from "@t3tools/contracts/factoryEvidence";
import type {
  AndroidVerifierPresetConfig,
  PluginManifest,
  VerifierCriterionObservation,
  VerifierRunInput,
  VerifierRunOutput,
} from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  ArtifactStorePort,
  type ArtifactStoreError,
} from "../../../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort, type VerdictPortError } from "../../../evidence/verdicts/VerdictPort.ts";
import { completePng } from "../../../evidence/artifacts/ReadableProof.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import {
  checkVisibleText,
  mobileCoverReason,
  screenGate,
  topTexts,
  unsupportedAssertion,
  type MobileJudgingContext,
  containsExcludedText,
  evaluateReviewNote,
  framesOverlap,
  missingScreenshot,
  noCheck,
  parseVisibleAssertion,
  RecordedScreenText,
  reviewFailure,
  validAssertionCount,
  validReviewTargets,
  type MarkRegion,
  type ScreenText,
} from "../VerifierAssertions.ts";
import { androidLogBoxNodes, judgeLogBox, logBoxDismissedNote } from "../LogBox.ts";
import {
  bindsToManifest,
  MobileBuildRecipe,
  STALE_FRESH_BUILD,
  UNBUILT_BINARY,
  type FreshMobileBuild,
} from "../MobileBuild.ts";
import {
  REDACTED_FIELD_VALUE,
  refuseDataChangingPreset,
  resolveMobileSignIn,
  scrubDeep,
  scrubReason,
  type MobileSignInPlan,
} from "../MobileSignIn.ts";
import { readApkPackageName } from "./ApkManifest.ts";
import {
  AndroidEmulatorDriver,
  type AndroidBackNavigationMode,
  type AndroidEmulatorObservation,
  type AndroidUiNode,
  validateAndroidLaunchUrl,
} from "./AndroidEmulatorDriver.ts";
import {
  ANDROID_VERIFIER_MANIFEST,
  ANDROID_VERIFIER_PLUGIN_NAME,
  ANDROID_VERIFIER_PLUGIN_VERSION,
} from "./manifest.ts";

/** What is stored and judged of a screen read: no secret, and no password field's text. */
const storedAndroidObservation = (
  observation: AndroidEmulatorObservation,
  plan: MobileSignInPlan,
): AndroidEmulatorObservation => {
  const stored = scrubDeep(
    {
      ...observation,
      uiHierarchy: observation.uiHierarchy.map((node) =>
        node.password && node.text ? { ...node, text: REDACTED_FIELD_VALUE } : node,
      ),
    },
    plan.secretValues,
    plan.presetTexts,
  );
  return observation.setupBlocked === undefined
    ? stored
    : { ...stored, setupBlocked: scrubReason(plan, observation.setupBlocked) };
};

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
  /** Why no build can be checked, such as no fresh build at this head. */
  readonly refusal?: string;
}

/**
 * Inspects the local Android `.apk` build artifact and git `HEAD` before running emulator checks.
 */
export class AndroidApkTargetInspector extends Context.Service<
  AndroidApkTargetInspector,
  {
    readonly inspectTarget: (input: {
      readonly repoPath: string;
      readonly originalRepo?: string | undefined;
      readonly preset: AndroidVerifierPresetConfig;
      readonly freshBuild?: FreshMobileBuild | undefined;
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
  assertionsExecuted: Schema.optional(Schema.Number),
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
      frame: Schema.optional(
        Schema.Struct({
          x: Schema.Number,
          y: Schema.Number,
          width: Schema.Number,
          height: Schema.Number,
        }),
      ),
    }),
  ),
  /** Screen text of the screenshot, so a later revision can compare a review mark with it. */
  screenText: Schema.optional(RecordedScreenText),
  focusedWindowType: Schema.optional(Schema.NullOr(Schema.String)),
  /** Why the screen was read before it settled after launch. */
  unsettled: Schema.optional(Schema.String),
  /** The build command and the head's blob of each build file it may run. */
  buildRecipe: Schema.optional(MobileBuildRecipe),
  markDispositions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        markId: Schema.String,
        reviewId: Schema.optional(Schema.String),
        criterionId: Schema.optional(Schema.String),
        status: Schema.Literals(["changed", "unchanged", "unchecked"]),
        reason: Schema.String,
      }),
    ),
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
  crashReports: Schema.NullOr(Schema.Array(Schema.String)),
  logcatErrors: Schema.NullOr(Schema.Array(Schema.String)),
  /** The app's other logcat error lines, kept as evidence; they never fail a run. */
  logcatOtherErrors: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  layoutIssues: Schema.NullOr(Schema.Array(Schema.String)),
  /** React Native LogBox notices and panels closed before the screen was read; not crashes. */
  logBoxDismissed: Schema.optional(Schema.Array(Schema.String)),
});
const encodeAndroidCrashJson = Schema.encodeSync(
  Schema.fromJsonString(AndroidCrashArtifactPayload),
);

const execGitHead = (repoPath: string, original = repoPath): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      resolveGit([repoPath, original]),
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "HEAD"],
      { cwd: repoPath, env: gitEnvironment, timeout: 10_000 },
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
 * Computes a deterministic `android-apk-build:<24-hex>` digest from a local `.apk` artifact, and
 * reads the package it declares. A package that cannot be read is null, never the preset's.
 */
export const computeAndroidApkBuildIdentity = (
  apkPath: string,
): {
  readonly buildId: string;
  readonly packageName: string | null;
} => {
  if (!NodeFS.existsSync(apkPath)) {
    throw new Error(`Missing Android APK at ${apkPath}.`);
  }
  const bytes = NodeFS.readFileSync(apkPath);
  return {
    buildId: `android-apk-build:${NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 24)}`,
    packageName: readApkPackageName(bytes),
  };
};

const UNREADABLE_APK_PACKAGE =
  "The built APK's package could not be read, so which app it installs is unknown and nothing was checked.";

export const layerLiveAndroidApkTargetInspector: Layer.Layer<AndroidApkTargetInspector> =
  Layer.succeed(AndroidApkTargetInspector, {
    inspectTarget: Effect.fn("AndroidApkTargetInspector.live.inspectTarget")(function* ({
      repoPath,
      originalRepo,
      preset,
      freshBuild,
    }) {
      const headRevision = yield* Effect.tryPromise({
        try: () => execGitHead(repoPath, originalRepo),
        catch: (cause) =>
          new AndroidVerifierError({
            reason: "target_inspection_failed",
            message: `Failed to read git HEAD in ${repoPath}: ${String(cause)}`,
          }),
      });
      const identity = {
        headRevision,
        packageName: preset.packageName,
        binaryKind: "android_emulator_apk" as const,
        platform: "android" as const,
      };
      // Whatever APK sits in a working tree may come from any earlier head.
      if (!freshBuild || freshBuild.headRevision !== headRevision)
        return {
          ...identity,
          buildId: "",
          apkPath: "",
          refusal: freshBuild ? STALE_FRESH_BUILD : UNBUILT_BINARY,
        };
      const computed = yield* Effect.try({
        try: () => computeAndroidApkBuildIdentity(freshBuild.artifactPath),
        catch: (cause) =>
          new AndroidVerifierError({
            reason: "target_inspection_failed",
            message: `Failed to inspect Android .apk build: ${String(cause)}`,
          }),
      });
      return {
        ...identity,
        buildId: computed.buildId,
        apkPath: freshBuild.artifactPath,
        packageName: computed.packageName ?? "",
        ...(computed.packageName === null ? { refusal: UNREADABLE_APK_PACKAGE } : {}),
      };
    }),
  });

export const layerFakeAndroidApkTargetInspector = (
  inspect: (input: {
    readonly repoPath: string;
    readonly preset: AndroidVerifierPresetConfig;
    readonly freshBuild?: FreshMobileBuild | undefined;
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
  readonly assertionsExecuted?: number;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause: BlockedCause | null;
}

export type AndroidCriterionEvaluator = (
  criterion: CriterionSpec,
  observation: AndroidEmulatorObservation,
  context?: MobileJudgingContext,
) => AndroidCriterionEvaluationResult;

function matchesActivity(activity: string, expected: string) {
  const name = activity.split(/[./]/).at(-1)?.toLowerCase();
  return (
    activity === expected ||
    name === expected.toLowerCase() ||
    name === expected.toLowerCase() + "activity"
  );
}

function parseBackAssertion(text: string) {
  const match =
    /^(?:Android )?(hardware|gesture) back navigation (?:pops ([\w.]+) and (?:shows|displays) (?:"([^"]+)"|'([^']+)')(?: on (?:"([^"]+)"|'([^']+)'))?|returns to (?:"([^"]+)"|'([^']+)'))\.?$/i.exec(
      text.trim(),
    );
  if (!match) return null;
  const present = (match[3] ?? match[4])?.trim();
  const to = (match[5] ?? match[6] ?? match[7] ?? match[8])?.trim();
  if (present === "" || to === "") return null;
  return {
    mode: match[1]?.toLowerCase() === "gesture" ? ("gesture" as const) : ("hardware_key" as const),
    from: match[2],
    present,
    to,
  };
}

/** Detects whether a criterion requires an Android-only hardware or gesture Back navigation check. */
export const detectAndroidBackNavigationRequirement = (
  criterion: CriterionSpec,
): { readonly required: boolean; readonly mode: AndroidBackNavigationMode } => {
  const back = parseBackAssertion(criterion.expectationText);
  return { required: back !== null, mode: back?.mode ?? "hardware_key" };
};

const nodeLabel = (node: AndroidUiNode) => `${node.text} ${node.contentDesc ?? ""}`.trim();

// The system names the app in the title of its "not responding" and crash windows.
const SYSTEM_REPORT = /^(?:Application Not Responding|Application Error): (\S+)$/;
const SYSTEM_DIALOG_TEXT = /\b(?:isn't responding|is not responding|keeps stopping|has stopped)\b/i;

/**
 * Deterministic evaluator for an Android Emulator criterion against observed UI hierarchy,
 * activity stack, Android-only Back navigation outcome, crash reports, and logcat errors.
 */
// The app must hold focus for the whole read: a system dialog over a hung app changes neither
// its resumed activity nor, when beside its text, what the dump shows of it.
const screenNotTheApp = (observation: AndroidEmulatorObservation) => {
  const { before = null, after = null } = observation.focus ?? {};
  if (before === null || after === null)
    return "Which window had focus could not be read, so the screen was not checked.";
  if (before !== after)
    return `Focus moved from ${before} to ${after} while the screen was read, so it was not checked.`;
  if (!after.startsWith(`${observation.packageName}/`))
    return `${after} had focus instead of ${observation.packageName}, so the screen was not checked.`;
  const dialog = observation.uiHierarchy.find(
    (node) => node.foreign && SYSTEM_DIALOG_TEXT.test(nodeLabel(node)),
  );
  return dialog
    ? `The system shows "${nodeLabel(dialog)}" on this screen, so it was not checked.`
    : undefined;
};

// Absences need the whole screen in the dump: one window, and nothing it cannot read.
const unreadAbsence = (observation: AndroidEmulatorObservation, absent: string) => {
  const windows = observation.uiHierarchy.filter(
    (node) => node.topLevel && (node.visible || node.foreign),
  ).length;
  if (windows > 1)
    return `The screen has ${windows} windows, so the absence of "${absent}" was not checked.`;
  const surface = observation.uiHierarchy.find((node) => node.visible && node.unreadable);
  return surface
    ? `The screen has a ${surface.className.split(".").at(-1)} the verifier cannot read, so the absence of "${absent}" was not checked.`
    : undefined;
};

// A dialog or RN Modal is its own window over the activity's, and the dump leaves out what it
// covers: a transparent overlay's dimmed text is on screen but in no dump. So no text is judged
// absent under it, whether the criterion expects it or forbids it.
const coveringWindow = (observation: AndroidEmulatorObservation) => {
  const type = observation.focusedWindowType;
  return type == null || type === "BASE_APPLICATION"
    ? undefined
    : `a dialog or modal window of the app (${type}) with focus over its screen, and Android's screen reader leaves out what it covers`;
};

// An unread window type may hide a dialog too, so no absence is proven under it either.
const unknownWindowAbsence = (observation: AndroidEmulatorObservation, absent: string) =>
  observation.focusedWindowType === null || observation.focusedWindowType === undefined
    ? `Which kind of window had focus could not be read, so whether a dialog covers part of the screen, and the absence of "${absent}", was not checked.`
    : undefined;

// Toasts are never in a uiautomator dump (plain or --windows), so no absence rules one out.
const TOAST_LIMIT = (absent: string) =>
  `Toasts never appear in Android's screen reader output, so this does not show that no toast said "${absent}".`;

// Another package's text never proves an absence either way: a system dialog may say it, or sit
// over the app's own text, so the screen may not be the app's.
const foreignAbsence = (observation: AndroidEmulatorObservation, absent: string) => {
  const nodes = observation.uiHierarchy;
  const foreign = nodes.filter((node) => node.foreign && nodeLabel(node));
  if (foreign.length === 0) return undefined;
  if (containsExcludedText(absent, foreign.map(nodeLabel).join(" ")))
    return `"${absent}" is shown by another app or the system on this screen, so whether the app shows it was not checked.`;
  // The dump lists views in drawing order: only a later one is drawn over the app's text.
  const over = foreign.filter((node) =>
    nodes.some(
      (mine, at) =>
        at < nodes.indexOf(node) &&
        mine.visible &&
        mine.frame &&
        node.frame &&
        nodeLabel(mine) &&
        framesOverlap(node.frame, mine.frame),
    ),
  );
  return over.length > 0
    ? `${over.length} ${over.length === 1 ? "item" : "items"} from another app or the system ${over.length === 1 ? "is" : "are"} drawn over the app's own text, so the absence of "${absent}" was not checked.`
    : undefined;
};

export const evaluateAndroidCriterionObservation: AndroidCriterionEvaluator = (
  criterion,
  observation,
  context,
) => {
  if (!validAssertionCount(observation.assertionsExecuted ?? 0)) {
    return noCheck(criterion, "No check completed. Review the verifier setup and retry.");
  }

  const failures: Array<string> = [];
  const unread: Array<string> = [];
  for (const [label, found] of [
    ["crash reports", observation.crashReports],
    ["crashes in logcat", observation.logcatErrors],
    ["layout issues", observation.layoutIssues],
  ] as const) {
    if (found === null) unread.push(label);
    else if (found.length > 0) failures.push(`${label}: ${found.join("; ")}`);
  }
  if (observation.appProcessAlive === false)
    failures.push("the app's process was not running when checked, so it exited after launch");
  else if (observation.appProcessAlive == null) unread.push("whether the app was running");
  const report = SYSTEM_REPORT.exec(observation.focus?.after ?? "");
  if (report?.[1] === observation.packageName)
    failures.push(`the system showed "${report[0]}" in front of the app`);
  // A crash or a dead process fails the run whatever the screen shows, even another app in front.
  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted: 1,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed Android Emulator failure on ${observation.packageName} (${observation.emulatorSerial}): ${failures.join(" | ")}.`,
      blockedCause: null,
    };
  }

  const notTheApp = screenNotTheApp(observation);
  if (notTheApp) return noCheck(criterion, notTheApp);

  const differentApp = (activity: string) =>
    activity.includes("/") && !activity.startsWith(observation.packageName + "/");
  if (
    differentApp(observation.resumedActivity) ||
    (observation.backNavigation && differentApp(observation.backNavigation.fromActivity))
  ) {
    return noCheck(
      criterion,
      "The Android observation does not match the launched app and emulator.",
    );
  }

  const logBox = judgeLogBox(androidLogBoxNodes(observation.uiHierarchy));
  if ("fatal" in logBox)
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted: 1,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed Android Emulator failure on ${observation.packageName} (${observation.emulatorSerial}): ${logBox.fatal}.${logBoxDismissedNote(observation.logBoxDismissed)}`,
      blockedCause: null,
    };
  if ("covered" in logBox) return noCheck(criterion, logBox.covered);
  if (logBox.noticeNodes.size > 0) {
    const nodes = observation.uiHierarchy;
    const notices = new Set(
      nodes.flatMap((node, index) =>
        logBox.noticeNodes.has(index) ? [`${node.text} ${node.contentDesc ?? ""}`.trim()] : [],
      ),
    );
    observation = {
      ...observation,
      uiHierarchy: nodes.filter((_, index) => !logBox.noticeNodes.has(index)),
      visibleTexts: observation.visibleTexts.filter((text) => !notices.has(text)),
    };
  }

  const back = parseBackAssertion(criterion.expectationText);
  const assertion = parseVisibleAssertion(criterion.expectationText, { namedScreens: true });
  if (!back && !observation.resumedActivity)
    return noCheck(
      criterion,
      "Which app was in front could not be read, so the screen was not checked.",
    );
  // Text a later view may cover counts only as unjudged.
  const labelsOf = (judged: boolean) =>
    observation.uiHierarchy
      .filter((node) => node.visible && !(judged && node.underLayer))
      .map((node) => `${node.text} ${node.contentDesc ?? ""}`)
      .join(" ")
      .trim();
  const visible = labelsOf(true);
  const unjudged = labelsOf(false);
  // What a person reads of the app on screen, in order, for reasons.
  const shownNodes = observation.uiHierarchy.filter(
    (node) => node.visible && !node.underLayer && !node.foreign,
  );
  const shownTexts = shownNodes.flatMap((node) => [
    ...new Set([node.text, node.contentDesc ?? ""].filter(Boolean)),
  ]);
  if (back) {
    const nav = observation.backNavigation;
    if (nav && (nav.fromActivity === "" || nav.toActivity === "" || !observation.resumedActivity)) {
      return noCheck(
        criterion,
        "The Android activity stack could not be read, so Back navigation was not checked.",
      );
    }
    if (
      !nav ||
      nav.mode !== back.mode ||
      !Number.isSafeInteger(nav.stackDepthBefore) ||
      nav.stackDepthBefore < 1 ||
      nav.stackDepthAfter !== observation.activityStack.length ||
      observation.activityStack[0] !== observation.resumedActivity ||
      nav.toActivity !== observation.resumedActivity ||
      (nav.poppedActivity &&
        nav.fromActivity === nav.toActivity &&
        nav.stackDepthBefore <= nav.stackDepthAfter)
    ) {
      return noCheck(criterion, "required Android Back navigation action was not executed");
    }
    if (!nav.poppedActivity) {
      failures.push(
        `Android ${nav.mode} Back navigation did not pop activity "${nav.fromActivity}"`,
      );
    } else {
      if (back.from && !matchesActivity(nav.fromActivity, back.from)) {
        failures.push(`unexpected source activity "${nav.fromActivity}"`);
      }
      if (!back.present && !back.to)
        return noCheck(criterion, "Missing expected Back navigation result.");
      if (back.to && !matchesActivity(nav.toActivity, back.to)) {
        failures.push(`unexpected target activity "${observation.resumedActivity}"`);
      }
    }
  } else if (!assertion || assertion.health) {
    return noCheck(
      criterion,
      `${unsupportedAssertion(criterion, "Android")} It also checks Back navigation to a named screen.`,
    );
  }
  let assertionsExecuted = back || failures.length > 0 ? 1 : 0;
  if (failures.length === 0) {
    if (observation.setupBlocked !== undefined) return noCheck(criterion, observation.setupBlocked);
    if (observation.starting !== undefined) return noCheck(criterion, observation.starting);
    if (!unjudged)
      return noCheck(
        criterion,
        "The app was still starting: the screen showed no text, so it was not checked.",
      );
    const gate =
      assertion &&
      screenGate(
        assertion,
        {
          visible,
          texts: shownTexts,
          ids: shownNodes.flatMap((node) =>
            node.resourceId ? [node.resourceId, node.resourceId.replace(/^[\w.]+:id\//, "")] : [],
          ),
          secureField: shownNodes.some((node) => node.password === true),
        },
        context,
      );
    if (gate) return noCheck(criterion, gate);
    const coverReason = (matches: (text: string) => boolean) =>
      mobileCoverReason(
        observation.uiHierarchy.filter(
          (node) => node.cover && node.visible && matches(`${node.text} ${node.contentDesc ?? ""}`),
        ),
      );
    const undecided = assertion
      ? checkVisibleText(assertion, visible, failures, observation.visibleTexts, {
          unjudged,
          screen: true,
          coverReason,
          unreadSurface: coveringWindow(observation),
        })
      : back?.present
        ? checkVisibleText({ present: back.present }, visible, failures, [], {
            unjudged,
            screen: true,
            coverReason,
          })
        : [];
    if (failures.length === 0 && undecided.length > 0)
      return noCheck(criterion, undecided.join(" "));
    const foreignUnchecked =
      assertion?.absent &&
      (foreignAbsence(observation, assertion.absent) ??
        unreadAbsence(observation, assertion.absent) ??
        unknownWindowAbsence(observation, assertion.absent));
    if (failures.length === 0 && foreignUnchecked) return noCheck(criterion, foreignUnchecked);
    if (assertion) assertionsExecuted += 1 + Number(!!assertion.absent);
    else if (back?.present) assertionsExecuted++;
  }

  const unsettled = `${observation.unsettled ? ` ${observation.unsettled}` : ""}${logBoxDismissedNote(observation.logBoxDismissed)}`;
  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed Android Emulator failure on ${observation.packageName} (${observation.emulatorSerial}): ${failures.join(" | ")}. The app showed: ${topTexts(shownTexts)}.${unsettled}`,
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
    assertionsExecuted,
    expectedSummary: criterion.expectationText,
    observedSummary: `Verified on android_emulator_apk ${observation.packageName} (${observation.emulatorSerial}, activity="${observation.resumedActivity}"${backNote}, observed activity and UI checks).${unread.length > 0 ? ` Not read on this run, so not checked: ${unread.join(", ")}.` : ""}${assertion?.absent ? ` ${TOAST_LIMIT(assertion.absent)}` : ""}${unsettled}`,
    blockedCause: null,
  };
};

export interface AndroidAnnotationMark {
  readonly markId: string;
  readonly note: string;
  /** Fractions of the annotated screenshot. */
  readonly region?: MarkRegion;
  /** Screen text recorded with the annotated screenshot, or why it could not be read. */
  readonly annotatedScreen?: ScreenText | string;
  readonly criterionId?: string;
  readonly reviewId?: string;
}

export interface AndroidMarkDisposition {
  readonly markId: string;
  readonly reviewId?: string;
  readonly criterionId?: string;
  readonly status: "changed" | "unchanged" | "unchecked";
  readonly reason: string;
}

// Until an emulator session replays a real dump, a changed mark says what it rests on.
export const ANDROID_MARK_CHECK_PROVEN_ON =
  "Android mark checks are proven against contract-shaped uiautomator fixtures only, not a live emulator capture.";

const markBase = (mark: AndroidAnnotationMark, criterionId?: string) => {
  const owner = mark.criterionId ?? criterionId;
  return {
    markId: mark.markId,
    ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
    ...(owner !== undefined ? { criterionId: owner } : {}),
  };
};

/** One disposition per review mark, comparing the marked place with the reviewed screenshot. */
const evaluateAndroidMarkDispositions = (
  marks: ReadonlyArray<AndroidAnnotationMark>,
  observation: AndroidEmulatorObservation,
  criterion: CriterionSpec,
): ReadonlyArray<AndroidMarkDisposition> => {
  const visible = observation.uiHierarchy
    .filter((node) => node.visible)
    .map((node) => `${node.text} ${node.contentDesc ?? ""}`)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const buttonLabels = observation.screenText && [
    ...new Set(observation.screenText.boxes.flatMap((box) => box.button ?? [])),
  ];
  // Covered text could fake either an added or a removed label.
  const layered = observation.uiHierarchy.some((node) => node.visible && node.underLayer);
  // A failed run still reaches marks; they need the app's own window in focus.
  const notTheApp = screenNotTheApp(observation);
  return marks.map((mark): AndroidMarkDisposition => {
    const base = markBase(mark, criterion.criterionId);
    if (notTheApp)
      return {
        ...base,
        status: "unchecked",
        reason: notTheApp.replace("the screen was", "this mark was"),
      };
    if (layered)
      return {
        ...base,
        status: "unchecked",
        reason:
          "Part of this screen may be under another view the verifier cannot see through, so this mark was not checked.",
      };
    if (!visible)
      return {
        ...base,
        status: "unchecked",
        reason: `Android returned no visible UI hierarchy to evaluate mark ${mark.markId}.`,
      };
    const annotated =
      mark.annotatedScreen ?? "The reviewed screenshot's screen text was not loaded.";
    const place =
      typeof annotated === "string"
        ? annotated
        : !mark.region
          ? "The mark has no place on the reviewed screenshot."
          : !observation.screenText
            ? "The uiautomator dump reported no screen positions for this revision."
            : { region: mark.region, annotated, current: observation.screenText };
    const result = evaluateReviewNote(
      mark.note,
      visible,
      buttonLabels,
      observation.visibleTexts,
      place,
      marks.filter((other) => other !== mark && other.reviewId === mark.reviewId),
    );
    return {
      ...base,
      ...result,
      // Without a place, a mark can at most be unchecked; the missing place is the reason.
      ...(result.status === "unchecked" && typeof place === "string" ? { reason: place } : {}),
      ...(result.status === "changed"
        ? { reason: `${result.reason} ${ANDROID_MARK_CHECK_PROVEN_ON}` }
        : {}),
    };
  });
};

export interface VerifyAndroidRunInput extends VerifierRunInput {
  readonly originalRepo?: string;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly evaluator?: AndroidCriterionEvaluator;
  /** The APK the runner built at this head; without it no in-tree binary is checked. */
  readonly freshBuild?: FreshMobileBuild;
  /** Review marks to re-check on this revision. */
  readonly marks?: ReadonlyArray<AndroidAnnotationMark>;
}

export interface VerifyAndroidRunOutput extends VerifierRunOutput {
  readonly markDispositions?: ReadonlyArray<AndroidMarkDisposition>;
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
    ) => Effect.Effect<VerifyAndroidRunOutput, AndroidVerifierError>;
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
      ...(input.marks?.length
        ? {
            markDispositions: input.marks.map((mark) => ({
              ...markBase(mark),
              status: "unchecked" as const,
              reason: observedSummary,
            })),
          }
        : {}),
    } satisfies VerifyAndroidRunOutput;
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
    if (!validReviewTargets(input.marks, androidCriteria)) {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "no_check_executed",
        "Review marks must each identify a single matching criterion and have unique ids.",
        recordedAtMs,
      );
    }

    const dataChanging = refuseDataChangingPreset(preset);
    if (dataChanging !== undefined)
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "no_check_executed",
        dataChanging,
        recordedAtMs,
      );
    const resolved = resolveMobileSignIn(preset, input.secrets);
    if ("refusal" in resolved)
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "no_check_executed",
        resolved.refusal,
        recordedAtMs,
      );
    const signInPlan = resolved.plan;
    for (const warning of signInPlan.warnings) yield* Effect.logWarning(warning);
    // Nothing stored or reported may hold a secret the run used.
    const scrub = (text: string) => scrubReason(signInPlan, text);

    // 1. Validate optional deep-link launchUrl against configured appLinkSchemes.
    const launchUrlExit = yield* Effect.result(
      validateAndroidLaunchUrl(
        preset.session?.launchUrl?.replaceAll("{token}", "token") ?? preset.launchUrl,
        preset.appLinkSchemes,
      ),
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
    const validatedLaunchUrl = signInPlan.launchUrl ?? null;

    // 2. Verify target git headRevision and .apk buildId before running any check.
    const actualTarget = yield* targetInspector.inspectTarget({
      repoPath: input.repoPath,
      originalRepo: input.originalRepo,
      preset,
      freshBuild: input.freshBuild,
    });
    if (actualTarget.refusal !== undefined) {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "missing_artifact",
        actualTarget.refusal,
        recordedAtMs,
      );
    }
    if (actualTarget.headRevision !== input.headRevision) {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "head_mismatch",
        `Target git head mismatch: expected ${input.headRevision}, observed ${actualTarget.headRevision}.`,
        recordedAtMs,
      );
    }
    const bound =
      actualTarget.buildId === input.buildId ||
      (input.freshBuild !== undefined && bindsToManifest(input.buildId, actualTarget.headRevision));
    if (!bound || actualTarget.packageName !== preset.packageName) {
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "build_mismatch",
        `Target Android app mismatch: expected ${preset.packageName} at ${input.buildId}, observed ${actualTarget.packageName} at ${actualTarget.buildId}.`,
        recordedAtMs,
      );
    }

    // 3. Open Android emulator session, reset/install .apk, and launch.
    if (preset.emulatorSerial === undefined && preset.deviceId === undefined)
      return yield* submitBlockedForAll(
        input,
        androidCriteria,
        "driver_unavailable",
        "No device configured: the preset names no emulatorSerial, so no emulator was touched.",
        recordedAtMs,
      );
    const sessionExit = yield* Effect.result(
      emulatorDriver.openSession({
        projectRoots: [input.repoPath, input.originalRepo ?? input.repoPath],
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
      const selectedDevice = preset.emulatorSerial ?? preset.deviceId;
      if (
        (selectedDevice !== undefined && session.emulatorSerial !== selectedDevice) ||
        (preset.emulatorDriver !== undefined && session.driverKind !== preset.emulatorDriver)
      ) {
        return yield* submitBlockedForAll(
          input,
          androidCriteria,
          "build_mismatch",
          "The opened emulator or driver does not match the verification preset.",
          recordedAtMs,
        );
      }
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
          ...(preset.readyMarker ? { readyMarker: preset.readyMarker } : {}),
          ...(preset.setupSteps ? { setupSteps: preset.setupSteps } : {}),
          ...(Object.keys(signInPlan.launchEnv).length > 0 ? { extras: signInPlan.launchEnv } : {}),
          ...(signInPlan.signIn ? { signIn: signInPlan.signIn } : {}),
          ...(signInPlan.sessionSignedIn ? { signedIn: signInPlan.sessionSignedIn } : {}),
          allowDataChangingTaps: preset.allowDataChangingTaps === true,
        }),
      );
      if (launchExit._tag === "Failure") {
        return yield* submitBlockedForAll(
          input,
          androidCriteria,
          "driver_unavailable",
          scrub(
            `Android app launch failed for ${preset.packageName}: ${launchExit.failure.message}`,
          ),
          recordedAtMs,
        );
      }

      const evaluator = input.evaluator ?? evaluateAndroidCriterionObservation;
      const observations: Array<VerifierCriterionObservation> = [];
      const resolvedMarks = new Map<string, AndroidMarkDisposition>();
      let callIndex = 0;

      for (const criterion of androidCriteria) {
        const applicableMarks = (input.marks ?? []).filter(
          (mark) => mark.criterionId === undefined || mark.criterionId === criterion.criterionId,
        );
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
          const observed = scrub(
            `Android Emulator inspection failed: ${inspectExit.failure.message}`,
          );
          for (const mark of applicableMarks) {
            resolvedMarks.set(mark.markId, {
              ...markBase(mark, criterion.criterionId),
              status: "unchecked",
              reason: observed,
            });
          }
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

        const launchedApp =
          inspectExit.success.packageName === preset.packageName &&
          inspectExit.success.emulatorSerial === session.emulatorSerial &&
          inspectExit.success.driverKind === session.driverKind &&
          inspectExit.success.launchUrl === validatedLaunchUrl;
        const emuObs = storedAndroidObservation(inspectExit.success, signInPlan);
        const screenshotComplete = launchedApp && (yield* completePng(emuObs.screenshotPng));
        const evaluation: AndroidCriterionEvaluationResult = launchedApp
          ? screenshotComplete
            ? evaluator(criterion, emuObs, { screens: preset.screens })
            : missingScreenshot(criterion)
          : {
              ...noCheck(
                criterion,
                "The Android observation does not match the launched app and emulator.",
              ),
              blockedCause: "build_mismatch",
            };
        const markDispositions = evaluation.executed
          ? evaluateAndroidMarkDispositions(applicableMarks, emuObs, criterion)
          : applicableMarks.map((mark): AndroidMarkDisposition => ({
              ...markBase(mark, criterion.criterionId),
              status: "unchecked",
              reason: `Criterion ${criterion.criterionId} was not executed (${evaluation.blockedCause ?? "no_check_executed"}).`,
            }));
        for (const disposition of markDispositions)
          resolvedMarks.set(disposition.markId, disposition);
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

        // A blocked read keeps its screen too, so the reason can be audited, as on iOS.
        if (launchedApp) {
          if (screenshotComplete)
            yield* recordProof("screenshot", "image/png", emuObs.screenshotPng);
          const screenshotId = screenshotComplete ? artifactIds.at(-1) : undefined;
          const hierarchyJson = encodeAndroidHierarchyJson({
            platform: "android",
            binaryKind: "android_emulator_apk",
            buildId: actualTarget.buildId,
            headRevision: actualTarget.headRevision,
            ...(input.freshBuild?.recipe ? { buildRecipe: input.freshBuild.recipe } : {}),
            packageName: emuObs.packageName,
            emulatorSerial: emuObs.emulatorSerial,
            driverKind: emuObs.driverKind,
            resumedActivity: emuObs.resumedActivity,
            activityStack: [...emuObs.activityStack],
            launchUrl: emuObs.launchUrl,
            assertionsExecuted: evaluation.assertionsExecuted ?? emuObs.assertionsExecuted,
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
              ...(node.frame !== undefined ? { frame: node.frame } : {}),
            })),
            ...(emuObs.screenText && screenshotId
              ? { screenText: { ...emuObs.screenText, screenshotId } }
              : {}),
            ...(emuObs.focusedWindowType !== undefined
              ? { focusedWindowType: emuObs.focusedWindowType }
              : {}),
            ...(emuObs.unsettled !== undefined ? { unsettled: emuObs.unsettled } : {}),
            ...(markDispositions.length > 0 ? { markDispositions: [...markDispositions] } : {}),
          });
          yield* recordProof("accessibility_tree", "application/json", textBytes(hierarchyJson));
          const crashJson = encodeAndroidCrashJson({
            platform: "android",
            binaryKind: "android_emulator_apk",
            emulatorSerial: emuObs.emulatorSerial,
            packageName: emuObs.packageName,
            crashReports: emuObs.crashReports && [...emuObs.crashReports],
            logcatErrors: emuObs.logcatErrors && [...emuObs.logcatErrors],
            ...(emuObs.logcatOtherErrors !== undefined
              ? { logcatOtherErrors: emuObs.logcatOtherErrors && [...emuObs.logcatOtherErrors] }
              : {}),
            layoutIssues: emuObs.layoutIssues && [...emuObs.layoutIssues],
            ...(emuObs.logBoxDismissed ? { logBoxDismissed: [...emuObs.logBoxDismissed] } : {}),
          });
          yield* recordProof("crash_log", "application/json", textBytes(crashJson));
        }

        const unresolved = reviewFailure(applicableMarks, markDispositions);
        const observedSummary = unresolved
          ? `${evaluation.observedSummary} ${unresolved.message}`
          : evaluation.observedSummary;
        const finalVerdict = !evaluation.executed
          ? ("blocked" as const)
          : evaluation.verdict === "pass" && unresolved
            ? unresolved.verdict
            : evaluation.verdict === "pass" && artifactIds.length === 0
              ? ("blocked" as const)
              : evaluation.verdict;
        const finalBlockedCause: BlockedCause | null =
          finalVerdict === "blocked"
            ? (evaluation.blockedCause ??
              (!evaluation.executed || unresolved ? "no_check_executed" : "missing_artifact"))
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
            observedSummary,
            blockedCause: finalBlockedCause,
            artifactIds,
            recordedAtMs,
          })
          .pipe(Effect.mapError(mapPortError));

        observations.push({
          criterionId: criterion.criterionId,
          expected: evaluation.expectedSummary,
          observed: observedSummary,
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
        ...(input.marks?.length
          ? {
              markDispositions: input.marks.map(
                (mark): AndroidMarkDisposition =>
                  resolvedMarks.get(mark.markId) ?? {
                    ...markBase(mark),
                    status: "unchecked",
                    reason: "No executed Android criterion matched this mark.",
                  },
              ),
            }
          : {}),
      } satisfies VerifyAndroidRunOutput;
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

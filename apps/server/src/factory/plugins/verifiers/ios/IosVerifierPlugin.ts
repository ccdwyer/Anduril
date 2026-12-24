import { resolveGit, gitEnvironment } from "../../../verification/TrustedTools.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads git HEAD for target build verification without hardcoding host paths.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 digests for .app binaries and proof artifacts.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads Info.plist and binary executable inside local simulator .app bundle.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins relative paths inside the target repo and .app bundle.
import * as NodePath from "node:path";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ArtifactBinding,
  ArtifactId,
  BlockedCause,
  CriterionSpec,
} from "@t3tools/contracts/factoryEvidence";
import type {
  IosVerifierPresetConfig,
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
  evaluateReviewNote,
  missingScreenshot,
  noCheck,
  parseVisibleAssertion,
  RecordedScreenText,
  reviewFailure,
  validReviewTargets,
  validAssertionCount,
  type ScreenText,
} from "../VerifierAssertions.ts";
import { judgeLogBox, logBoxDismissedNote } from "../LogBox.ts";
import {
  bindsToManifest,
  MobileBuildRecipe,
  STALE_FRESH_BUILD,
  UNBUILT_BINARY,
  type FreshMobileBuild,
} from "../MobileBuild.ts";
import { readInfoPlistStrings } from "./InfoPlist.ts";
import {
  REDACTED_FIELD_VALUE,
  refuseDataChangingPreset,
  resolveMobileSignIn,
  scrubDeep,
  scrubReason,
  type MobileSignInPlan,
} from "../MobileSignIn.ts";
import { IosAccountProvider, type IosAccountProviderError } from "./IosAccountProvider.ts";
import {
  IosSimulatorDriver,
  isSecureIosNode,
  launchScreenOnly,
  validateIosLaunchUrl,
  type IosSimulatorObservation,
} from "./IosSimulatorDriver.ts";
import {
  IOS_VERIFIER_MANIFEST,
  IOS_VERIFIER_PLUGIN_NAME,
  IOS_VERIFIER_PLUGIN_VERSION,
} from "./manifest.ts";

/** What is stored and judged of a screen read: no secret, and no secure field's value. */
const storedIosObservation = (
  observation: IosSimulatorObservation,
  plan: MobileSignInPlan,
): IosSimulatorObservation => {
  const stored = scrubDeep(
    {
      ...observation,
      accessibilityTree: observation.accessibilityTree.map((node) =>
        isSecureIosNode(node) && node.value !== undefined
          ? { ...node, value: REDACTED_FIELD_VALUE }
          : node,
      ),
    },
    plan.secretValues,
    plan.presetTexts,
  );
  return observation.setupBlocked === undefined
    ? stored
    : { ...stored, setupBlocked: scrubReason(plan, observation.setupBlocked) };
};

export class IosVerifierError extends Schema.TaggedError<IosVerifierError>()("IosVerifierError", {
  reason: Schema.Literals(["invalid_preset", "target_inspection_failed", "port_error"]),
  message: Schema.String,
}) {}

export interface IosAppTargetIdentity {
  readonly headRevision: string;
  readonly buildId: string;
  readonly appPath: string;
  readonly bundleId: string;
  readonly binaryKind: "ios_simulator_build";
  /** CFBundleShortVersionString of the built app. */
  readonly appVersion: string | null;
  /** Why no build can be checked, such as no fresh build at this head. */
  readonly refusal?: string;
}

/**
 * Inspects the local iOS Simulator `.app` bundle (`Info.plist` + binary digest) and git HEAD
 * before running simulator verification checks.
 */
export class IosAppTargetInspector extends Context.Service<
  IosAppTargetInspector,
  {
    readonly inspectTarget: (input: {
      readonly repoPath: string;
      readonly originalRepo?: string | undefined;
      readonly preset: IosVerifierPresetConfig;
      readonly freshBuild?: FreshMobileBuild | undefined;
    }) => Effect.Effect<IosAppTargetIdentity, IosVerifierError>;
  }
>()("t3/factory/plugins/verifiers/ios/IosVerifierPlugin/IosAppTargetInspector") {}

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256Text = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const AccessibilityArtifactPayload = Schema.Struct({
  binaryKind: Schema.Literal("ios_simulator_build"),
  buildId: Schema.String,
  headRevision: Schema.String,
  bundleId: Schema.String,
  simulatorUdid: Schema.String,
  appVersion: Schema.NullOr(Schema.String),
  activeScreen: Schema.String,
  launchUrl: Schema.NullOr(Schema.String),
  assertionsExecuted: Schema.optional(Schema.Number),
  visibleTexts: Schema.Array(Schema.String),
  nodes: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      label: Schema.String,
      value: Schema.optional(Schema.String),
      enabled: Schema.Boolean,
      visible: Schema.Boolean,
      testId: Schema.optional(Schema.String),
    }),
  ),
  /** Screen text of the screenshot, so a later revision can compare a review mark with it. */
  screenText: Schema.optional(RecordedScreenText),
  /** The build command and the head's blob of each build file it may run. */
  buildRecipe: Schema.optional(MobileBuildRecipe),
  /** The tool that read the screen, its version, and why that version may read it differently. */
  inspector: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      version: Schema.NullOr(Schema.String),
      warning: Schema.optional(Schema.String),
    }),
  ),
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
const encodeAccessibilityJson = Schema.encodeSync(
  Schema.fromJsonString(AccessibilityArtifactPayload),
);

export interface IosAnnotationRegion {
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
}

export interface IosAnnotationMark {
  readonly markId: string;
  readonly note: string;
  /** Fractions of the annotated screenshot. */
  readonly region?: IosAnnotationRegion;
  /** Screen text recorded with the annotated screenshot, or why it could not be read. */
  readonly annotatedScreen?: ScreenText | string;
  readonly criterionId?: string;
  readonly reviewId?: string;
}

export type IosMarkDispositionStatus = "changed" | "unchanged" | "unchecked";

export interface IosMarkDisposition {
  readonly markId: string;
  readonly reviewId?: string;
  readonly criterionId?: string;
  readonly status: IosMarkDispositionStatus;
  readonly reason: string;
}

export type IosMarkEvaluator = (
  marks: ReadonlyArray<IosAnnotationMark>,
  observation: IosSimulatorObservation,
  criterion: CriterionSpec,
) => ReadonlyArray<IosMarkDisposition>;

const CrashArtifactPayload = Schema.Struct({
  binaryKind: Schema.Literal("ios_simulator_build"),
  simulatorUdid: Schema.String,
  bundleId: Schema.String,
  crashReports: Schema.NullOr(Schema.Array(Schema.String)),
  consoleErrors: Schema.NullOr(Schema.Array(Schema.String)),
  layoutIssues: Schema.NullOr(Schema.Array(Schema.String)),
  foregroundBundleId: Schema.NullOr(Schema.String),
  appProcessAlive: Schema.NullOr(Schema.Boolean),
  crashSettleMs: Schema.NullOr(Schema.Number),
  /** React Native LogBox notices and panels closed before the screen was read; not crashes. */
  logBoxDismissed: Schema.optional(Schema.Array(Schema.String)),
});
const encodeCrashJson = Schema.encodeSync(Schema.fromJsonString(CrashArtifactPayload));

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

const collectAppFiles = (appPath: string): string[] => {
  const files: string[] = [];
  for (const entry of NodeFS.readdirSync(appPath, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const relative = NodePath.relative(appPath, NodePath.join(entry.parentPath, entry.name));
    if (!entry.isFile()) throw new Error(`Unsupported iOS bundle entry: ${relative}.`);
    files.push(relative.split(NodePath.sep).join("/"));
  }
  return files.sort();
};

/**
 * Computes a deterministic `ios-sim-build:<24-hex>` digest over every file in a built `.app`, and
 * reads its bundle id and version from Info.plist (XML or binary). An unreadable bundle id is
 * null, never the preset's.
 */
export const computeIosAppBuildIdentity = (
  appPath: string,
): {
  readonly buildId: string;
  readonly bundleId: string | null;
  /** CFBundleShortVersionString, the app's marketing version. */
  readonly appVersion: string | null;
  readonly hashedComponents: ReadonlyArray<string>;
} => {
  const hashedComponents = collectAppFiles(appPath);
  if (!hashedComponents.includes("Info.plist")) {
    throw new Error(`Missing Info.plist in iOS simulator bundle at ${appPath}.`);
  }
  const plistBytes = NodeFS.readFileSync(NodePath.join(appPath, "Info.plist"));
  const plist = readInfoPlistStrings(plistBytes);
  const bundleId = plist?.get("CFBundleIdentifier") || null;
  const executableName = plist?.get("CFBundleExecutable") || null;
  const appVersion = plist?.get("CFBundleShortVersionString") || null;
  if (executableName !== null && !hashedComponents.includes(executableName)) {
    throw new Error(`Missing CFBundleExecutable "${executableName}" inside ${appPath}.`);
  }

  const hash = NodeCrypto.createHash("sha256");
  for (const relative of hashedComponents) {
    const bytes =
      relative === "Info.plist"
        ? plistBytes
        : NodeFS.readFileSync(NodePath.join(appPath, relative));
    hash.update(relative);
    hash.update("\0");
    hash.update(NodeCrypto.createHash("sha256").update(bytes).digest());
  }

  return {
    buildId: `ios-sim-build:${hash.digest("hex").slice(0, 24)}`,
    bundleId,
    appVersion,
    hashedComponents,
  };
};

const UNREADABLE_APP_BUNDLE_ID =
  "The built app's bundle id could not be read from its Info.plist, so which app it installs is unknown and nothing was checked.";

export const layerLiveIosAppTargetInspector = Layer.succeed(IosAppTargetInspector, {
  inspectTarget: Effect.fn("IosAppTargetInspector.live.inspectTarget")(function* ({
    repoPath,
    originalRepo,
    preset,
    freshBuild,
  }) {
    const headRevision = yield* Effect.tryPromise({
      try: () => execGitHead(repoPath, originalRepo),
      catch: (cause) =>
        new IosVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to read git HEAD in ${repoPath}: ${String(cause)}`,
        }),
    });
    // Whatever .app sits in a working tree may come from any earlier head.
    if (!freshBuild || freshBuild.headRevision !== headRevision)
      return {
        headRevision,
        buildId: "",
        appPath: "",
        bundleId: preset.bundleId,
        binaryKind: "ios_simulator_build" as const,
        appVersion: null,
        refusal: freshBuild ? STALE_FRESH_BUILD : UNBUILT_BINARY,
      };
    const computed = yield* Effect.try({
      try: () => computeIosAppBuildIdentity(freshBuild.artifactPath),
      catch: (cause) =>
        new IosVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to inspect simulator .app bundle: ${String(cause)}`,
        }),
    });
    return {
      headRevision,
      buildId: computed.buildId,
      appPath: freshBuild.artifactPath,
      bundleId: computed.bundleId ?? "",
      binaryKind: "ios_simulator_build" as const,
      appVersion: computed.appVersion,
      ...(computed.bundleId === null ? { refusal: UNREADABLE_APP_BUNDLE_ID } : {}),
    };
  }),
});

export const layerFakeIosAppTargetInspector = (
  inspect: (input: {
    readonly repoPath: string;
    readonly preset: IosVerifierPresetConfig;
    readonly freshBuild?: FreshMobileBuild | undefined;
  }) => IosAppTargetIdentity | Effect.Effect<IosAppTargetIdentity, IosVerifierError>,
) =>
  Layer.succeed(IosAppTargetInspector, {
    inspectTarget: Effect.fn("IosAppTargetInspector.fake.inspectTarget")(function* (input) {
      const result = inspect(input);
      if (Effect.isEffect(result)) {
        return yield* result;
      }
      return result;
    }),
  });

export interface IosCriterionEvaluationResult {
  readonly verdict: "pass" | "fail" | "blocked";
  readonly executed: boolean;
  readonly assertionsExecuted?: number;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause: BlockedCause | null;
}

export type IosCriterionEvaluator = (
  criterion: CriterionSpec,
  observation: IosSimulatorObservation,
  context?: MobileJudgingContext,
) => IosCriterionEvaluationResult;

const APPLICATION_ROLE = /^(?:XCUIElementType|AX)?Application$/i;

// The application root is labelled with the app's name even on a blank screen. Text a later
// view may cover counts only where `judged` is false.
const screenLabels = (observation: IosSimulatorObservation, judged = true) =>
  observation.accessibilityTree
    .filter(
      (node) => node.visible && !(judged && node.underLayer) && !APPLICATION_ROLE.test(node.role),
    )
    .map((node) => `${node.label}${node.value ? ` ${node.value}` : ""}`);

/**
 * Default deterministic evaluator for an iOS Simulator criterion against observed screen text,
 * accessibility tree, crash reports, console errors, and layout issues.
 */
export const evaluateIosCriterionObservation: IosCriterionEvaluator = (
  criterion,
  observation,
  context,
) => {
  if (
    observation.assertionsExecuted !== undefined &&
    !validAssertionCount(observation.assertionsExecuted)
  ) {
    return noCheck(criterion, "No check completed. Review the verifier setup and retry.");
  }

  const failures: Array<string> = [];
  const unread: Array<string> = [];
  for (const [label, found] of [
    ["crash reports", observation.crashReports],
    ["console errors", observation.consoleErrors],
    ["layout issues", observation.layoutIssues],
  ] as const) {
    if (found === null) unread.push(label);
    // A dev build logs errors and keeps running, as Android's logcat errors do: evidence only.
    else if (found.length > 0 && label !== "console errors")
      failures.push(`${label}: ${found.join("; ")}`);
  }
  if (observation.appProcessAlive === false)
    failures.push("the app's process was not running when checked, so it exited after launch");
  else if (observation.appProcessAlive == null) unread.push("whether the app was running");
  // A crash or an exited app fails the run whatever the screen shows, even another app in front.
  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted: 1,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed iOS Simulator failure on ${observation.bundleId} (${observation.simulatorUdid}): ${failures.join(" | ")}.`,
      blockedCause: null,
    };
  }
  if (observation.setupBlocked !== undefined) return noCheck(criterion, observation.setupBlocked);
  if (observation.unboundScreen !== undefined) return noCheck(criterion, observation.unboundScreen);
  if (observation.foregroundBundleId == null)
    return noCheck(
      criterion,
      "Which app was in front could not be read, so the screen was not checked.",
    );
  if (observation.foregroundBundleId !== observation.bundleId)
    return noCheck(
      criterion,
      `${observation.foregroundBundleId} was in front instead of ${observation.bundleId}, so the screen was not checked.${observation.unsettled === undefined ? "" : ` ${observation.unsettled}`}`,
    );

  if (observation.starting !== undefined) return noCheck(criterion, observation.starting);
  const logBox = judgeLogBox(observation.accessibilityTree);
  if ("fatal" in logBox)
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted: 1,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed iOS Simulator failure on ${observation.bundleId} (${observation.simulatorUdid}): ${logBox.fatal}.${logBoxDismissedNote(observation.logBoxDismissed)}`,
      blockedCause: null,
    };
  if ("covered" in logBox) return noCheck(criterion, logBox.covered);
  if (logBox.noticeNodes.size > 0) {
    const tree = observation.accessibilityTree;
    const notices = new Set(
      tree.flatMap((node, index) => (logBox.noticeNodes.has(index) ? [node.label] : [])),
    );
    observation = {
      ...observation,
      accessibilityTree: tree.filter((_, index) => !logBox.noticeNodes.has(index)),
      visibleTexts: observation.visibleTexts.filter((text) => !notices.has(text)),
    };
  }
  const assertion = parseVisibleAssertion(criterion.expectationText, { namedScreens: true });
  if (!assertion) return noCheck(criterion, unsupportedAssertion(criterion, "iOS"));
  const visible = screenLabels(observation).join(" ").trim();
  // What a person reads on screen, in order, for reasons: each text once, without the app's name.
  const shownTexts = observation.accessibilityTree.flatMap((node) =>
    node.visible && !node.underLayer && !APPLICATION_ROLE.test(node.role)
      ? [...new Set([node.label, node.value ?? ""])]
      : [],
  );
  const unjudged = screenLabels(observation, false).join(" ").trim();
  const launchScreen = launchScreenOnly(observation.accessibilityTree);
  if (launchScreen !== undefined || !unjudged)
    return noCheck(
      criterion,
      `The app was still starting: ${launchScreen ?? "the screen showed no text"}, so it was not checked.`,
    );
  const gate = screenGate(
    assertion,
    {
      visible,
      texts: shownTexts,
      ids: observation.accessibilityTree.flatMap((node) =>
        node.visible && !node.underLayer && node.testId !== undefined ? [node.testId] : [],
      ),
      secureField: observation.accessibilityTree.some(
        (node) => node.visible && !node.underLayer && isSecureIosNode(node),
      ),
    },
    context,
  );
  if (gate !== undefined) return noCheck(criterion, gate);
  // "Zero crashes" needs the crash folder and a running app: an exit leaves no report at once.
  const healthNeeds =
    assertion.health === "crashes"
      ? ["crash reports", "whether the app was running"]
      : assertion.health !== undefined
        ? [assertion.health]
        : [];
  const healthUnread = healthNeeds.filter((need) => unread.includes(need));
  if (healthUnread.length > 0)
    return noCheck(
      criterion,
      `On this run ${healthUnread.join(" and ")} could not be read, so "${assertion.health}" was not checked.`,
    );
  const consoleErrors = observation.consoleErrors ?? [];
  if (assertion.health === "console errors" && consoleErrors.length > 0)
    failures.push(`console errors: ${consoleErrors.join("; ")}`);
  const undecided = checkVisibleText(assertion, visible, failures, observation.visibleTexts, {
    unjudged,
    screen: true,
    coverReason: (matches: (text: string) => boolean) =>
      mobileCoverReason(
        observation.accessibilityTree.filter(
          (node) =>
            node.cover &&
            node.visible &&
            !APPLICATION_ROLE.test(node.role) &&
            matches(`${node.label} ${node.value ?? ""}`),
        ),
      ),
    unreadSurface: observation.unreadSurface,
  });
  if (failures.length === 0 && undecided.length > 0) return noCheck(criterion, undecided.join(" "));
  const assertionsExecuted = 1 + Number(!!assertion.absent) + Number(!!assertion.health);
  const unsettled = `${observation.unsettled === undefined ? "" : ` ${observation.unsettled}`}${logBoxDismissedNote(observation.logBoxDismissed)}`;

  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed iOS Simulator failure on ${observation.bundleId} (${observation.simulatorUdid}): ${failures.join(" | ")}. The app showed: ${topTexts(shownTexts)}.${unsettled}`,
      blockedCause: null,
    };
  }

  const crashWindow =
    observation.crashSettleMs !== undefined
      ? `until ${observation.crashSettleMs / 1000} s after the screen was read`
      : "until the screen was read";
  const clean = [
    ...(unread.includes("crash reports") ? [] : [`no crash report from launch ${crashWindow}`]),
    ...(unread.includes("console errors")
      ? []
      : consoleErrors.length === 0
        ? ["no console errors"]
        : [`console errors, kept as evidence and not failures: ${consoleErrors.join("; ")}`]),
    ...(unread.includes("layout issues") ? [] : ["no layout issues"]),
  ];
  return {
    verdict: "pass",
    executed: true,
    assertionsExecuted,
    expectedSummary: criterion.expectationText,
    observedSummary: `Verified on ios_simulator_build ${observation.bundleId} (${observation.simulatorUdid}, visible text, screen="${observation.activeScreen}"${clean.length > 0 ? `; ${clean.join(", ")}` : ""}).${unread.length > 0 ? ` Not read on this run, so not checked: ${unread.join(", ")}.` : ""}${unsettled}`,
    blockedCause: null,
  };
};

/**
 * Deterministic per-mark re-verification evaluator (DC `_verifier_marks.md` discipline).
 * Reports one disposition (`changed | unchanged | unchecked`) per PM screenshot annotation mark
 * and fails unresolved reviews.
 */
// Until a device session replays a real bridge capture, a changed mark says what it rests on.
const IOS_MARK_CHECK_PROVEN_ON =
  "iOS mark checks are proven against contract-shaped bridge fixtures only, not a live device capture.";

const evaluateIosMarkDispositions: IosMarkEvaluator = (marks, observation, criterion) => {
  const visibleA11yLabels = screenLabels(observation);
  const visible = visibleA11yLabels.join(" ").trim();
  const labels = new Set(visibleA11yLabels);
  const additional = observation.visibleTexts.filter((text) => !labels.has(text));
  const buttonLabels = observation.accessibilityTree
    .filter((node) => node.visible && /^(?:XCUIElementType|AX)?Button$/i.test(node.role))
    .map((node) => node.label.trim());
  // Covered text could fake either an added or a removed label.
  const layered = observation.accessibilityTree.some((node) => node.visible && node.underLayer);

  return marks.map((mark): IosMarkDisposition => {
    const base = {
      markId: mark.markId,
      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
      criterionId: mark.criterionId ?? criterion.criterionId,
    };
    // A failed run still reaches marks; they need the app's own screen on this simulator.
    if (
      observation.unboundScreen !== undefined ||
      observation.foregroundBundleId !== observation.bundleId
    )
      return {
        ...base,
        status: "unchecked",
        reason:
          observation.unboundScreen ??
          "The app was not shown in front on this simulator, so this mark was not checked.",
      };
    if (layered)
      return {
        ...base,
        status: "unchecked",
        reason:
          "Part of this screen may be under another view the verifier cannot see through, so this mark was not checked.",
      };
    if (!visible) {
      return {
        ...base,
        status: "unchecked",
        reason: `Screen "${observation.activeScreen}" had no observable visible text or accessibility nodes to evaluate mark ${mark.markId}.`,
      };
    }

    const annotated =
      mark.annotatedScreen ?? "The reviewed screenshot's screen text was not loaded.";
    const place =
      typeof annotated === "string"
        ? annotated
        : !mark.region
          ? "The mark has no place on the reviewed screenshot."
          : !observation.screenText
            ? "The accessibility bridge reported no screen positions for this revision."
            : { region: mark.region, annotated, current: observation.screenText };
    const result = evaluateReviewNote(
      mark.note,
      visible,
      buttonLabels,
      additional,
      place,
      marks.filter((other) => other !== mark && other.reviewId === mark.reviewId),
    );
    return {
      ...base,
      ...result,
      ...(result.status === "changed"
        ? { reason: `${result.reason} ${IOS_MARK_CHECK_PROVEN_ON}` }
        : {}),
    };
  });
};

export interface VerifyIosRunInput extends VerifierRunInput {
  readonly originalRepo?: string;
  readonly secrets?: Readonly<Record<string, string>>;
  /** The .app the runner built at this head; without it no in-tree binary is checked. */
  readonly freshBuild?: FreshMobileBuild;
  readonly evaluator?: IosCriterionEvaluator;
  /** Optional PM screenshot annotation marks to re-verify on this revision. */
  readonly marks?: ReadonlyArray<IosAnnotationMark>;
  readonly markEvaluator?: IosMarkEvaluator;
}

export interface VerifyIosRunOutput extends VerifierRunOutput {
  /** Per-mark re-verification dispositions when PM annotation `marks` were supplied. */
  readonly markDispositions?: ReadonlyArray<IosMarkDisposition>;
}

/**
 * B2-6 Independent iOS / Expo Verifier Plugin (`factory.verifier.ios`).
 * Verifies local simulator `.app` builds ($0 EAS credits), enforces exact `headRevision` &
 * `.app` `buildId` matching, binds 8-field proof artifacts with `ios_simulator_build` provenance,
 * and never triggers EAS builds/updates or touches `OutboundDispatcher`.
 */
export class IosVerifierPlugin extends Context.Service<
  IosVerifierPlugin,
  {
    readonly manifest: PluginManifest;
    readonly verify: (
      input: VerifyIosRunInput,
    ) => Effect.Effect<VerifyIosRunOutput, IosVerifierError>;
  }
>()("t3/factory/plugins/verifiers/ios/IosVerifierPlugin") {}

const mapPortError = (err: ArtifactStoreError | VerdictPortError | IosAccountProviderError) =>
  new IosVerifierError({
    reason: "port_error",
    message: err.message,
  });

const make = Effect.gen(function* () {
  const artifactStore = yield* ArtifactStorePort;
  const verdictPort = yield* VerdictPort;
  const simulatorDriver = yield* IosSimulatorDriver;
  const accountProvider = yield* IosAccountProvider;
  const targetInspector = yield* IosAppTargetInspector;

  const uncheckedDispositionsForMarks = (
    marks: ReadonlyArray<IosAnnotationMark> | undefined,
    reason: string,
  ): ReadonlyArray<IosMarkDisposition> | undefined => {
    if (marks === undefined || marks.length === 0) return undefined;
    return marks.map((mark) => ({
      markId: mark.markId,
      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
      ...(mark.criterionId !== undefined ? { criterionId: mark.criterionId } : {}),
      status: "unchecked" as const,
      reason,
    }));
  };

  const submitBlockedForAll = Effect.fn("IosVerifierPlugin.submitBlockedForAll")(function* (
    input: VerifyIosRunInput,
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
          headRevision: input.headRevision,
          buildId: input.buildId,
          pluginName: IOS_VERIFIER_PLUGIN_NAME,
          pluginVersion: IOS_VERIFIER_PLUGIN_VERSION,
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
    const markDispositions = uncheckedDispositionsForMarks(input.marks, observedSummary);
    return {
      pluginName: IOS_VERIFIER_PLUGIN_NAME,
      pluginVersion: IOS_VERIFIER_PLUGIN_VERSION,
      platform: "ios" as const,
      headRevision: input.headRevision,
      buildId: input.buildId,
      templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
      observations,
      recordedAtMs,
      ...(markDispositions !== undefined ? { markDispositions } : {}),
    } satisfies VerifyIosRunOutput;
  });

  const verify = Effect.fn("IosVerifierPlugin.verify")(function* (input: VerifyIosRunInput) {
    if (input.preset.platform !== "ios") {
      return yield* new IosVerifierError({
        reason: "invalid_preset",
        message: `IosVerifierPlugin requires an ios preset, received platform "${input.preset.platform}".`,
      });
    }
    const preset = input.preset;
    const iosCriteria = input.criteria.filter((criterion) => criterion.platform === "ios");
    const recordedAtMs = yield* Clock.currentTimeMillis;
    if (!validReviewTargets(input.marks, iosCriteria)) {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "no_check_executed",
        "Review marks must each identify a single matching criterion and have unique ids.",
        recordedAtMs,
      );
    }

    const dataChanging = refuseDataChangingPreset(preset);
    if (dataChanging !== undefined)
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "no_check_executed",
        dataChanging,
        recordedAtMs,
      );

    // 1. Validate optional deep-link launchUrl against configured appLinkSchemes (A-10 X3).
    const launchUrlExit = yield* Effect.result(
      validateIosLaunchUrl(
        preset.session?.launchUrl?.replaceAll("{token}", "token") ?? preset.launchUrl,
        preset.appLinkSchemes,
      ),
    );
    if (launchUrlExit._tag === "Failure") {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "driver_unavailable",
        `Invalid iOS launchUrl scheme: ${launchUrlExit.failure.message}`,
        recordedAtMs,
      );
    }

    // 2. Verify target git headRevision and simulator .app buildId before running any check.
    const actualTarget = yield* targetInspector.inspectTarget({
      repoPath: input.repoPath,
      originalRepo: input.originalRepo,
      preset,
      freshBuild: input.freshBuild,
    });
    if (actualTarget.refusal !== undefined) {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "missing_artifact",
        actualTarget.refusal,
        recordedAtMs,
      );
    }
    if (actualTarget.headRevision !== input.headRevision) {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "head_mismatch",
        `Target git head mismatch: expected ${input.headRevision}, observed ${actualTarget.headRevision}.`,
        recordedAtMs,
      );
    }
    const bound =
      actualTarget.buildId === input.buildId ||
      (input.freshBuild !== undefined && bindsToManifest(input.buildId, actualTarget.headRevision));
    if (!bound || actualTarget.bundleId !== preset.bundleId) {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "build_mismatch",
        `Target iOS app mismatch: expected ${preset.bundleId} at ${input.buildId}, observed ${actualTarget.bundleId} at ${actualTarget.buildId}.`,
        recordedAtMs,
      );
    }

    // 3. Prepare pluggable account provider & optional login (defaults to no-op for public apps).
    const accountExit = yield* Effect.result(
      accountProvider.prepare({
        config: preset.accountProvider,
        login: preset.login,
        repoPath: input.repoPath,
        originalRepo: input.originalRepo,
        ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
      }),
    );
    if (accountExit._tag === "Failure") {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "driver_unavailable",
        `iOS account provider preparation failed: ${accountExit.failure.message}`,
        recordedAtMs,
      );
    }
    const accountContext = accountExit.success;
    const resolved = resolveMobileSignIn(preset, input.secrets, accountContext.credentials);
    if ("refusal" in resolved) {
      yield* accountContext.cleanup();
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "no_check_executed",
        resolved.refusal,
        recordedAtMs,
      );
    }
    const signInPlan = resolved.plan;
    for (const warning of signInPlan.warnings) yield* Effect.logWarning(warning);
    const validatedLaunchUrl = signInPlan.launchUrl ?? null;
    const launchEnv = { ...accountContext.launchEnv, ...signInPlan.launchEnv };
    // Nothing stored or reported may hold a secret the run used.
    const scrub = (text: string) => scrubReason(signInPlan, text);
    const block = (cause: BlockedCause, observed: string) =>
      submitBlockedForAll(input, iosCriteria, cause, scrub(observed), recordedAtMs);

    return yield* Effect.gen(function* () {
      // 4. Open simulator session, reset cleanly, install .app, and launch.
      const sessionExit = yield* Effect.result(
        simulatorDriver.openSession({
          projectRoots: [input.repoPath, input.originalRepo ?? input.repoPath],
          preset,
          timeoutMs: preset.timeoutMs ?? 60_000,
          wdaListenerPid: input.freshBuild?.wdaListenerPid,
        }),
      );
      if (sessionExit._tag === "Failure") {
        return yield* block(
          "driver_unavailable",
          `iOS Simulator failed to open: ${sessionExit.failure.message}`,
        );
      }
      const session = sessionExit.success;

      return yield* Effect.gen(function* () {
        if (preset.simulatorUdid !== undefined && session.simulatorUdid !== preset.simulatorUdid) {
          return yield* submitBlockedForAll(
            input,
            iosCriteria,
            "build_mismatch",
            "The opened simulator does not match the verification preset.",
            recordedAtMs,
          );
        }
        const resetExit = yield* Effect.result(
          session.resetAndInstall({
            appPath: actualTarget.appPath,
            bundleId: preset.bundleId,
            resetMode: preset.resetMode ?? "uninstall_reinstall",
          }),
        );
        if (resetExit._tag === "Failure") {
          return yield* block(
            "driver_unavailable",
            `iOS Simulator reset/install failed: ${resetExit.failure.message}`,
          );
        }

        const launchExit = yield* Effect.result(
          session.launch({
            bundleId: preset.bundleId,
            launchUrl: validatedLaunchUrl,
            launchEnv,
            ...(preset.readyMarker ? { readyMarker: preset.readyMarker } : {}),
            ...(preset.setupSteps ? { setupSteps: preset.setupSteps } : {}),
            ...(signInPlan.signIn ? { signIn: signInPlan.signIn } : {}),
            ...(signInPlan.sessionSignedIn ? { signedIn: signInPlan.sessionSignedIn } : {}),
            allowDataChangingTaps: preset.allowDataChangingTaps === true,
          }),
        );
        if (launchExit._tag === "Failure") {
          return yield* block(
            "driver_unavailable",
            `iOS app launch failed for ${preset.bundleId}: ${launchExit.failure.message}`,
          );
        }

        const evaluator = input.evaluator ?? evaluateIosCriterionObservation;
        const markEvaluator = input.markEvaluator ?? evaluateIosMarkDispositions;
        const observations: Array<VerifierCriterionObservation> = [];
        const resolvedMarksById = new Map<string, IosMarkDisposition>();
        let callIndex = 0;

        for (const criterion of iosCriteria) {
          const applicableMarks = (input.marks ?? []).filter(
            (mark) => mark.criterionId === undefined || mark.criterionId === criterion.criterionId,
          );
          const inspectExit = yield* Effect.result(
            session.inspect({
              criterion,
              bundleId: preset.bundleId,
              launchUrl: validatedLaunchUrl,
              login: preset.login,
              launchEnv,
            }),
          );
          if (inspectExit._tag === "Failure") {
            const observed = scrub(
              `iOS Simulator inspection failed: ${inspectExit.failure.message}`,
            );
            for (const mark of applicableMarks) {
              if (!resolvedMarksById.has(mark.markId)) {
                resolvedMarksById.set(mark.markId, {
                  markId: mark.markId,
                  ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
                  criterionId: mark.criterionId ?? criterion.criterionId,
                  status: "unchecked",
                  reason: observed,
                });
              }
            }
            yield* verdictPort
              .submit({
                criterionId: criterion.criterionId,
                requestId: input.requestId,
                runId: input.runId,
                attemptId: input.attemptId,
                intentRevision: input.intentRevision,
                headRevision: input.headRevision,
                buildId: input.buildId,
                pluginName: IOS_VERIFIER_PLUGIN_NAME,
                pluginVersion: IOS_VERIFIER_PLUGIN_VERSION,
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
            inspectExit.success.bundleId === preset.bundleId &&
            inspectExit.success.simulatorUdid === session.simulatorUdid &&
            inspectExit.success.launchUrl === validatedLaunchUrl;
          const simObs = storedIosObservation(inspectExit.success, signInPlan);
          const screenshotComplete = launchedApp && (yield* completePng(simObs.screenshotPng));
          const evaluation: IosCriterionEvaluationResult = launchedApp
            ? screenshotComplete
              ? evaluator(criterion, simObs, { screens: preset.screens })
              : missingScreenshot(criterion)
            : {
                ...noCheck(
                  criterion,
                  "The iOS observation does not match the launched app and simulator.",
                ),
                blockedCause: "build_mismatch",
              };
          const criterionMarkDispositions =
            applicableMarks.length > 0
              ? evaluation.executed
                ? markEvaluator(applicableMarks, simObs, criterion)
                : applicableMarks.map((mark): IosMarkDisposition => ({
                    markId: mark.markId,
                    ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
                    criterionId: mark.criterionId ?? criterion.criterionId,
                    status: "unchecked",
                    reason: `Criterion ${criterion.criterionId} was not executed (${evaluation.blockedCause ?? "no_check_executed"}).`,
                  }))
              : [];
          for (const disp of criterionMarkDispositions) {
            resolvedMarksById.set(disp.markId, disp);
          }

          const artifactIds: Array<ArtifactId> = [];

          const recordProof = Effect.fn("IosVerifierPlugin.recordProof")(function* (
            kind: "screenshot" | "accessibility_tree" | "crash_log",
            mimeType: string,
            bytes: Uint8Array,
          ) {
            callIndex += 1;
            const toolCallId = TrimmedNonEmptyString.make(
              `ios-verifier:${sha256Text(`${input.runId}:${input.attemptId}:${criterion.criterionId}:${kind}:${callIndex}`).slice(0, 16)}`,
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

          // A blocked read keeps its screen too, so the reason can be audited (E10).
          if (launchedApp) {
            if (screenshotComplete)
              yield* recordProof("screenshot", "image/png", simObs.screenshotPng);
            const screenshotId = screenshotComplete ? artifactIds.at(-1) : undefined;
            const a11yJson = encodeAccessibilityJson({
              binaryKind: "ios_simulator_build",
              buildId: actualTarget.buildId,
              headRevision: actualTarget.headRevision,
              ...(input.freshBuild?.recipe ? { buildRecipe: input.freshBuild.recipe } : {}),
              ...(simObs.inspector ? { inspector: simObs.inspector } : {}),
              bundleId: simObs.bundleId,
              simulatorUdid: simObs.simulatorUdid,
              appVersion: actualTarget.appVersion,
              activeScreen: simObs.activeScreen,
              launchUrl: simObs.launchUrl,
              assertionsExecuted: evaluation.assertionsExecuted ?? simObs.assertionsExecuted,
              visibleTexts: [...simObs.visibleTexts],
              nodes: simObs.accessibilityTree.map((node) => ({
                role: node.role,
                label: node.label,
                ...(node.value !== undefined ? { value: node.value } : {}),
                enabled: node.enabled,
                visible: node.visible,
                ...(node.testId !== undefined ? { testId: node.testId } : {}),
              })),
              ...(simObs.screenText && screenshotId
                ? { screenText: { ...simObs.screenText, screenshotId } }
                : {}),
              ...(criterionMarkDispositions.length > 0
                ? {
                    markDispositions: criterionMarkDispositions.map((disp) => ({
                      markId: disp.markId,
                      ...(disp.reviewId !== undefined ? { reviewId: disp.reviewId } : {}),
                      ...(disp.criterionId !== undefined ? { criterionId: disp.criterionId } : {}),
                      status: disp.status,
                      reason: disp.reason,
                    })),
                  }
                : {}),
            });
            yield* recordProof("accessibility_tree", "application/json", textBytes(a11yJson));
            const crashJson = encodeCrashJson({
              binaryKind: "ios_simulator_build",
              simulatorUdid: simObs.simulatorUdid,
              bundleId: simObs.bundleId,
              crashReports: simObs.crashReports && [...simObs.crashReports],
              consoleErrors: simObs.consoleErrors && [...simObs.consoleErrors],
              layoutIssues: simObs.layoutIssues && [...simObs.layoutIssues],
              foregroundBundleId: simObs.foregroundBundleId ?? null,
              appProcessAlive: simObs.appProcessAlive ?? null,
              crashSettleMs: simObs.crashSettleMs ?? null,
              ...(simObs.logBoxDismissed ? { logBoxDismissed: [...simObs.logBoxDismissed] } : {}),
            });
            yield* recordProof("crash_log", "application/json", textBytes(crashJson));
          }

          const unresolved = reviewFailure(applicableMarks, criterionMarkDispositions);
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
              headRevision: input.headRevision,
              buildId: input.buildId,
              pluginName: IOS_VERIFIER_PLUGIN_NAME,
              pluginVersion: IOS_VERIFIER_PLUGIN_VERSION,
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

        // Preserve exact 1:1 mark reporting order for every supplied mark.
        const allMarkDispositions: ReadonlyArray<IosMarkDisposition> | undefined =
          input.marks !== undefined && input.marks.length > 0
            ? input.marks.map(
                (mark): IosMarkDisposition =>
                  resolvedMarksById.get(mark.markId) ?? {
                    markId: mark.markId,
                    ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
                    ...(mark.criterionId !== undefined ? { criterionId: mark.criterionId } : {}),
                    status: "unchecked",
                    reason: "No executed iOS criterion matched this mark.",
                  },
              )
            : undefined;

        return {
          pluginName: IOS_VERIFIER_PLUGIN_NAME,
          pluginVersion: IOS_VERIFIER_PLUGIN_VERSION,
          platform: "ios" as const,
          headRevision: input.headRevision,
          buildId: input.buildId,
          templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
          observations,
          recordedAtMs,
          ...(allMarkDispositions !== undefined ? { markDispositions: allMarkDispositions } : {}),
        } satisfies VerifyIosRunOutput;
      }).pipe(Effect.ensuring(session.close()));
    }).pipe(Effect.ensuring(accountContext.cleanup()));
  });

  return IosVerifierPlugin.of({
    manifest: IOS_VERIFIER_MANIFEST,
    verify,
  });
});

export const layer = Layer.effect(IosVerifierPlugin, make);

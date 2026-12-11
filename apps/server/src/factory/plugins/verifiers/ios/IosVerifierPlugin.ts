// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads git HEAD for target build verification without hardcoding host paths.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 digests for .app binaries and proof artifacts.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads Info.plist and binary executable inside local simulator .app bundle.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins relative paths inside the target repo and .app bundle.
import * as NodePath from "node:path";

import {
  TrimmedNonEmptyString,
  type ArtifactBinding,
  type ArtifactId,
  type BlockedCause,
  type CriterionSpec,
  type IosVerifierPresetConfig,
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
import { IosAccountProvider, type IosAccountProviderError } from "./IosAccountProvider.ts";
import {
  IosSimulatorDriver,
  validateIosLaunchUrl,
  type IosSimulatorObservation,
} from "./IosSimulatorDriver.ts";
import {
  IOS_VERIFIER_MANIFEST,
  IOS_VERIFIER_PLUGIN_NAME,
  IOS_VERIFIER_PLUGIN_VERSION,
} from "./manifest.ts";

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
  readonly runtimeVersion: string | null;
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
      readonly preset: IosVerifierPresetConfig;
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
  runtimeVersion: Schema.NullOr(Schema.String),
  activeScreen: Schema.String,
  launchUrl: Schema.NullOr(Schema.String),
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
  readonly region?: IosAnnotationRegion;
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
  crashReports: Schema.Array(Schema.String),
  consoleErrors: Schema.Array(Schema.String),
  layoutIssues: Schema.Array(Schema.String),
});
const encodeCrashJson = Schema.encodeSync(Schema.fromJsonString(CrashArtifactPayload));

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

const extractPlistString = (plistText: string, key: string): string | null => {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`);
  return plistText.match(pattern)?.[1]?.trim() ?? null;
};

const JS_EXPO_IDENTITY_EXACT_NAMES = new Set([
  "main.jsbundle",
  "index.android.bundle",
  "Expo.plist",
  "EXUpdates.plist",
  "app.manifest",
  "app.config",
  "app.json",
  "metadata.json",
]);

const JS_EXPO_IDENTITY_DIRS = new Set(["EXUpdates", "assets"]);

const collectJsExpoBundleFiles = (appPath: string): ReadonlyArray<string> => {
  const realRoot = NodeFS.realpathSync(appPath);
  const collected: Array<string> = [];

  const walk = (dir: string, insideTrackedDir: boolean): void => {
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      // Skip symlinks pointing outside the .app bundle.
      let realEntry: string;
      try {
        realEntry = NodeFS.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (realEntry !== realRoot && !realEntry.startsWith(`${realRoot}${NodePath.sep}`)) {
        continue;
      }
      const relPosix = NodePath.relative(appPath, fullPath).split(NodePath.sep).join("/");
      if (entry.isDirectory()) {
        const isTracked =
          insideTrackedDir ||
          JS_EXPO_IDENTITY_DIRS.has(entry.name) ||
          entry.name.endsWith(".bundle");
        walk(fullPath, isTracked);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        const isJsOrExpoAsset =
          insideTrackedDir ||
          JS_EXPO_IDENTITY_EXACT_NAMES.has(entry.name) ||
          lower.endsWith(".jsbundle") ||
          lower.endsWith(".hbc") ||
          lower.endsWith(".bundle.map");
        if (isJsOrExpoAsset) {
          collected.push(relPosix);
        }
      }
    }
  };

  walk(appPath, false);
  return collected.sort((a, b) => a.localeCompare(b));
};

/**
 * Computes a deterministic `ios-sim-build:<sha256>` digest from `Info.plist`, the main app
 * executable binary, AND JS/Expo/Hermes bundle & update assets (`main.jsbundle`, `*.hbc`,
 * `Expo.plist`, `app.manifest`, `EXUpdates/**`, `assets/**`, `*.bundle/**`) inside a local
 * `.app` bundle so JS/resource-only Expo changes always produce a distinct `buildId`.
 */
export const computeIosAppBuildIdentity = (
  appPath: string,
  fallbackBundleId: string,
): {
  readonly buildId: string;
  readonly bundleId: string;
  readonly runtimeVersion: string | null;
  readonly hashedComponents: ReadonlyArray<string>;
} => {
  const infoPlistPath = NodePath.join(appPath, "Info.plist");
  if (!NodeFS.existsSync(infoPlistPath)) {
    throw new Error(`Missing Info.plist in iOS simulator bundle at ${appPath}.`);
  }
  const plistBytes = NodeFS.readFileSync(infoPlistPath);
  const plistText = plistBytes.toString("utf8");
  const bundleId = extractPlistString(plistText, "CFBundleIdentifier") ?? fallbackBundleId;
  const executableName = extractPlistString(plistText, "CFBundleExecutable");
  const runtimeVersion = extractPlistString(plistText, "CFBundleShortVersionString");

  const hash = NodeCrypto.createHash("sha256");
  const hashedComponents: Array<string> = ["Info.plist"];
  hash.update("Info.plist");
  hash.update(plistBytes);

  if (executableName !== null) {
    const execPath = NodePath.join(appPath, executableName);
    if (!NodeFS.existsSync(execPath)) {
      throw new Error(`Missing CFBundleExecutable "${executableName}" inside ${appPath}.`);
    }
    hashedComponents.push(executableName);
    hash.update(executableName);
    hash.update(NodeFS.readFileSync(execPath));
  }

  const jsExpoFiles = collectJsExpoBundleFiles(appPath);
  for (const relPosix of jsExpoFiles) {
    const absPath = NodePath.join(appPath, ...relPosix.split("/"));
    hashedComponents.push(relPosix);
    hash.update("\0");
    hash.update(relPosix);
    hash.update("\0");
    hash.update(NodeFS.readFileSync(absPath));
  }

  return {
    buildId: `ios-sim-build:${hash.digest("hex").slice(0, 24)}`,
    bundleId,
    runtimeVersion,
    hashedComponents,
  };
};

export const layerLiveIosAppTargetInspector = Layer.succeed(IosAppTargetInspector, {
  inspectTarget: Effect.fn("IosAppTargetInspector.live.inspectTarget")(function* ({
    repoPath,
    preset,
  }) {
    const headRevision = yield* Effect.tryPromise({
      try: () => execGitHead(repoPath),
      catch: (cause) =>
        new IosVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to read git HEAD in ${repoPath}: ${String(cause)}`,
        }),
    });
    const resolvedAppPath =
      preset.appPath !== undefined
        ? NodePath.isAbsolute(preset.appPath)
          ? preset.appPath
          : NodePath.join(repoPath, preset.appPath)
        : NodePath.join(
            repoPath,
            preset.derivedDataDir ?? "ios/build",
            "Build/Products/Release-iphonesimulator/App.app",
          );
    const computed = yield* Effect.try({
      try: () => computeIosAppBuildIdentity(resolvedAppPath, preset.bundleId),
      catch: (cause) =>
        new IosVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to inspect simulator .app bundle: ${String(cause)}`,
        }),
    });
    return {
      headRevision,
      buildId: computed.buildId,
      appPath: resolvedAppPath,
      bundleId: computed.bundleId,
      binaryKind: "ios_simulator_build" as const,
      runtimeVersion: computed.runtimeVersion,
    };
  }),
});

export const layerFakeIosAppTargetInspector = (
  inspect: (input: {
    readonly repoPath: string;
    readonly preset: IosVerifierPresetConfig;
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
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause: BlockedCause | null;
}

export type IosCriterionEvaluator = (
  criterion: CriterionSpec,
  observation: IosSimulatorObservation,
) => IosCriterionEvaluationResult;

const extractQuotedTokens = (text: string): ReadonlyArray<string> => {
  const matches = [...text.matchAll(/'([^']+)'|"([^"]+)"/g)];
  return matches.map((m) => (m[1] ?? m[2] ?? "").trim()).filter((token) => token.length > 0);
};

/**
 * Default deterministic evaluator for an iOS Simulator criterion against observed screen text,
 * accessibility tree, crash reports, console errors, and layout issues.
 */
export const evaluateIosCriterionObservation: IosCriterionEvaluator = (criterion, observation) => {
  if (observation.assertionsExecuted !== undefined && observation.assertionsExecuted <= 0) {
    return {
      verdict: "blocked",
      executed: false,
      expectedSummary: criterion.expectationText,
      observedSummary: "Zero iOS Simulator assertions were executed for this criterion.",
      blockedCause: "no_check_executed",
    };
  }

  const failures: Array<string> = [];
  if (observation.crashReports.length > 0) {
    failures.push(`crash reports: ${observation.crashReports.join("; ")}`);
  }
  if (observation.consoleErrors.length > 0) {
    failures.push(`console errors: ${observation.consoleErrors.join("; ")}`);
  }
  if (observation.layoutIssues.length > 0) {
    failures.push(`layout issues: ${observation.layoutIssues.join("; ")}`);
  }

  const visibleA11yLabels = observation.accessibilityTree
    .filter((node) => node.visible)
    .map((node) => `${node.label}${node.value ? ` ${node.value}` : ""}`);
  const hasObservedUiContent = observation.visibleTexts.length > 0 || visibleA11yLabels.length > 0;
  const combinedObserved = [
    observation.activeScreen,
    ...observation.visibleTexts,
    ...visibleA11yLabels,
  ].join(" ");

  const lowerExpectation = criterion.expectationText.toLowerCase();
  const quotedTokens = extractQuotedTokens(criterion.expectationText);
  const forbidsQuoted =
    lowerExpectation.includes("must not contain") ||
    lowerExpectation.includes("does not show") ||
    lowerExpectation.includes("no longer displays");

  // S1-05: Negative ("does not show") checks cannot pass vacuous empty UI observations.
  if (forbidsQuoted && quotedTokens.length > 0 && !hasObservedUiContent) {
    return {
      verdict: "blocked",
      executed: false,
      expectedSummary: criterion.expectationText,
      observedSummary:
        "Cannot verify absence of forbidden text because no visibleTexts or accessibilityTree nodes were observed.",
      blockedCause: "no_check_executed",
    };
  }

  // S1-05: Count criterion-specific assertions actually executed (never vacuous pass).
  let assertionsExecuted = 0;
  for (const token of quotedTokens) {
    assertionsExecuted += 1;
    const present = combinedObserved.includes(token);
    if (forbidsQuoted && present) {
      failures.push(`forbidden label/text "${token}" was still visible`);
    } else if (!forbidsQuoted && !present) {
      failures.push(
        `expected label/text "${token}" not found on screen "${observation.activeScreen}"`,
      );
    }
  }

  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed iOS Simulator failure on ${observation.bundleId} (${observation.simulatorUdid}): ${failures.join(" | ")}.`,
      blockedCause: null,
    };
  }

  if (assertionsExecuted <= 0) {
    return {
      verdict: "blocked",
      executed: false,
      expectedSummary: criterion.expectationText,
      observedSummary:
        "No criterion-specific verifiable iOS assertion could be executed for this criterion.",
      blockedCause: "no_check_executed",
    };
  }

  return {
    verdict: "pass",
    executed: true,
    expectedSummary: criterion.expectationText,
    observedSummary: `Verified on ios_simulator_build ${observation.bundleId} (${observation.simulatorUdid}, ${assertionsExecuted} criterion assertion(s), screen="${observation.activeScreen}", 0 crashes/console/layout issues).`,
    blockedCause: null,
  };
};

/**
 * Deterministic per-mark re-verification evaluator (DC `_verifier_marks.md` discipline).
 * Reports one disposition (`changed | unchanged | unchecked`) per PM screenshot annotation mark
 * without altering the criterion's own pass/fail/blocked verdict.
 */
const evaluateIosMarkDispositions: IosMarkEvaluator = (marks, observation, criterion) => {
  const visibleA11yLabels = observation.accessibilityTree
    .filter((node) => node.visible)
    .map((node) => `${node.label}${node.value ? ` ${node.value}` : ""}`);
  const hasObservedUi = observation.visibleTexts.length > 0 || visibleA11yLabels.length > 0;
  const combinedObserved = [
    observation.activeScreen,
    ...observation.visibleTexts,
    ...visibleA11yLabels,
  ].join(" ");

  return marks.map((mark): IosMarkDisposition => {
    const base = {
      markId: mark.markId,
      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
      criterionId: mark.criterionId ?? criterion.criterionId,
    };
    if (!hasObservedUi) {
      return {
        ...base,
        status: "unchecked",
        reason: `Screen "${observation.activeScreen}" had no observable visible text or accessibility nodes to evaluate mark ${mark.markId}.`,
      };
    }

    const quotedTokens = extractQuotedTokens(mark.note);
    if (quotedTokens.length === 0) {
      return {
        ...base,
        status: "unchecked",
        reason: `Mark ${mark.markId} note has no verifiable quoted text target for deterministic AX/text matching.`,
      };
    }

    const lowerNote = mark.note.toLowerCase();
    const forbidsQuoted =
      lowerNote.includes("remove") ||
      lowerNote.includes("hide") ||
      lowerNote.includes("must not contain") ||
      lowerNote.includes("does not show") ||
      lowerNote.includes("no longer");

    const unmet: Array<string> = [];
    for (const token of quotedTokens) {
      const present = combinedObserved.includes(token);
      if (forbidsQuoted && present) {
        unmet.push(`"${token}" is still visible`);
      } else if (!forbidsQuoted && !present) {
        unmet.push(`"${token}" was not found`);
      }
    }

    if (unmet.length > 0) {
      return {
        ...base,
        status: "unchanged",
        reason: `Observed screen "${observation.activeScreen}" did not satisfy mark ${mark.markId}: ${unmet.join("; ")}.`,
      };
    }
    return {
      ...base,
      status: "changed",
      reason: `Observed screen "${observation.activeScreen}" satisfied mark ${mark.markId} (${quotedTokens.length} token check(s)).`,
    };
  });
};

export interface VerifyIosRunInput extends VerifierRunInput {
  readonly secrets?: Readonly<Record<string, string>>;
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

    // 1. Validate optional deep-link launchUrl against configured appLinkSchemes (A-10 X3).
    const launchUrlExit = yield* Effect.result(
      validateIosLaunchUrl(preset.launchUrl, preset.appLinkSchemes),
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
    const validatedLaunchUrl = launchUrlExit.success;

    // 2. Verify target git headRevision and simulator .app buildId before running any check.
    const actualTarget = yield* targetInspector.inspectTarget({
      repoPath: input.repoPath,
      preset,
    });
    if (actualTarget.headRevision !== input.headRevision) {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "head_mismatch",
        `Target git head mismatch: expected ${input.headRevision}, observed ${actualTarget.headRevision}.`,
        recordedAtMs,
      );
    }
    if (actualTarget.buildId !== input.buildId) {
      return yield* submitBlockedForAll(
        input,
        iosCriteria,
        "build_mismatch",
        `Target iOS simulator .app buildId mismatch: expected ${input.buildId}, observed ${actualTarget.buildId}.`,
        recordedAtMs,
      );
    }

    // 3. Prepare pluggable account provider & optional login (defaults to no-op for public apps).
    const accountExit = yield* Effect.result(
      accountProvider.prepare({
        config: preset.accountProvider,
        login: preset.login,
        repoPath: input.repoPath,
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

    return yield* Effect.gen(function* () {
      // 4. Open simulator session, reset cleanly, install .app, and launch.
      const sessionExit = yield* Effect.result(
        simulatorDriver.openSession({
          preset,
          timeoutMs: preset.timeoutMs ?? 60_000,
        }),
      );
      if (sessionExit._tag === "Failure") {
        return yield* submitBlockedForAll(
          input,
          iosCriteria,
          "driver_unavailable",
          `iOS Simulator failed to open: ${sessionExit.failure.message}`,
          recordedAtMs,
        );
      }
      const session = sessionExit.success;

      return yield* Effect.gen(function* () {
        const resetExit = yield* Effect.result(
          session.resetAndInstall({
            appPath: actualTarget.appPath,
            bundleId: preset.bundleId,
            resetMode: preset.resetMode ?? "uninstall_reinstall",
          }),
        );
        if (resetExit._tag === "Failure") {
          return yield* submitBlockedForAll(
            input,
            iosCriteria,
            "driver_unavailable",
            `iOS Simulator reset/install failed: ${resetExit.failure.message}`,
            recordedAtMs,
          );
        }

        const launchExit = yield* Effect.result(
          session.launch({
            bundleId: preset.bundleId,
            launchUrl: validatedLaunchUrl,
            launchEnv: accountContext.launchEnv,
          }),
        );
        if (launchExit._tag === "Failure") {
          return yield* submitBlockedForAll(
            input,
            iosCriteria,
            "driver_unavailable",
            `iOS app launch failed for ${preset.bundleId}: ${launchExit.failure.message}`,
            recordedAtMs,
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
              launchEnv: accountContext.launchEnv,
              ...(accountContext.credentials !== undefined
                ? { credentials: accountContext.credentials }
                : {}),
            }),
          );
          if (inspectExit._tag === "Failure") {
            const observed = `iOS Simulator inspection failed: ${inspectExit.failure.message}`;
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

          const simObs = inspectExit.success;
          const evaluation = evaluator(criterion, simObs);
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

          if (evaluation.executed) {
            yield* recordProof("screenshot", "image/png", simObs.screenshotPng);
            const a11yJson = encodeAccessibilityJson({
              binaryKind: "ios_simulator_build",
              buildId: actualTarget.buildId,
              headRevision: actualTarget.headRevision,
              bundleId: simObs.bundleId,
              simulatorUdid: simObs.simulatorUdid,
              runtimeVersion: actualTarget.runtimeVersion,
              activeScreen: simObs.activeScreen,
              launchUrl: simObs.launchUrl,
              visibleTexts: [...simObs.visibleTexts],
              nodes: simObs.accessibilityTree.map((node) => ({
                role: node.role,
                label: node.label,
                ...(node.value !== undefined ? { value: node.value } : {}),
                enabled: node.enabled,
                visible: node.visible,
                ...(node.testId !== undefined ? { testId: node.testId } : {}),
              })),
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
              crashReports: [...simObs.crashReports],
              consoleErrors: [...simObs.consoleErrors],
              layoutIssues: [...simObs.layoutIssues],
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
              headRevision: input.headRevision,
              buildId: input.buildId,
              pluginName: IOS_VERIFIER_PLUGIN_NAME,
              pluginVersion: IOS_VERIFIER_PLUGIN_VERSION,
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

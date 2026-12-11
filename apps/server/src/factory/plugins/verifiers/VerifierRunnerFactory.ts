// @effect-diagnostics nodeBuiltinImport:off -- Uses node:child_process/crypto/fs/path to run validated preset builds, synthesize capture IDs, and resolve candidate dist/ dirs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  TrimmedNonEmptyString,
  VerdictId,
  type BlockedCause,
  type CriterionPlatform,
  type PluginManifest,
  type VerdictRecord,
  type VerifierRunInput,
  type VerifierRunOutput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ArtifactStorePort } from "../../b2/ports/ArtifactStorePort.ts";
import { VerdictPort, VerdictPortError } from "../../b2/ports/VerdictPort.ts";
import {
  VerifierLauncherError,
  type VerifierExecutionContext,
  type VerifierPluginRunner,
} from "../host/VerifierLauncher.ts";
import {
  AndroidEmulatorDriver,
  makeAdbAndroidEmulatorDriver,
} from "./android/AndroidEmulatorDriver.ts";
import {
  AndroidApkTargetInspector,
  AndroidVerifierPlugin,
  layer as layerAndroidVerifierPlugin,
  layerLiveAndroidApkTargetInspector,
  type AndroidCriterionEvaluator,
} from "./android/AndroidVerifierPlugin.ts";
import { ANDROID_VERIFIER_MANIFEST, ANDROID_VERIFIER_PLUGIN_NAME } from "./android/manifest.ts";
import { IosAccountProvider, makeLiveIosAccountProvider } from "./ios/IosAccountProvider.ts";
import {
  IosSimulatorDriver,
  makeSimctlIosSimulatorDriver,
  type SimctlIosSimulatorDriverOptions,
} from "./ios/IosSimulatorDriver.ts";
import {
  IosAppTargetInspector,
  IosVerifierPlugin,
  layer as layerIosVerifierPlugin,
  layerLiveIosAppTargetInspector,
  type IosAnnotationMark,
  type IosCriterionEvaluator,
  type IosMarkEvaluator,
} from "./ios/IosVerifierPlugin.ts";
import { IOS_VERIFIER_MANIFEST, IOS_VERIFIER_PLUGIN_NAME } from "./ios/manifest.ts";
import { WEB_VERIFIER_MANIFEST, WEB_VERIFIER_PLUGIN_NAME } from "./web/manifest.ts";
import { WebAccountProvider, makeLiveWebAccountProvider } from "./web/WebAccountProvider.ts";
import {
  WebBrowserDriver,
  makeHttpDomWebBrowserDriver,
  makePlaywrightWebBrowserDriver,
} from "./web/WebBrowserDriver.ts";
import {
  WebTargetInspector,
  WebVerifierPlugin,
  computeBuildDirectoryDigest,
  layer as layerWebVerifierPlugin,
  layerLiveWebTargetInspector,
  type WebAnnotationMark,
  type WebCriterionEvaluator,
  type WebMarkEvaluator,
} from "./web/WebVerifierPlugin.ts";

export type VerifierPluginId =
  | typeof WEB_VERIFIER_PLUGIN_NAME
  | typeof IOS_VERIFIER_PLUGIN_NAME
  | typeof ANDROID_VERIFIER_PLUGIN_NAME;

export type CandidateValidationFailureReason =
  | "missing_candidate_manifest"
  | "missing_candidate_build"
  | "missing_frozen_criteria"
  | "driver_unavailable";

export interface CandidateValidationResult {
  readonly ok: boolean;
  readonly reason: CandidateValidationFailureReason | null;
  readonly blockedCause: BlockedCause | null;
  readonly detail: string | null;
}

export interface ProductionVerifierRunOutput extends VerifierRunOutput {
  /** Typed block reason when strict candidate-manifest, frozen-criteria, or driver checks fail. */
  readonly blockedReason?: CandidateValidationFailureReason;
}

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const PLACEHOLDER_HEADS = new Set(["head", "main", "master", "latest", "tbd", "unknown", "none"]);
const PLACEHOLDER_BUILD_IDS = new Set(["tbd", "unknown", "none", "latest", "placeholder"]);
const GENERIC_FALLBACK_CRITERION_RE =
  /^Verify (?:web|ios|android) acceptance criteria for request .+ at intent revision \d+\.$/;

export interface CandidateValidationOptions {
  /** Reject `repoPath === process.cwd()` to enforce owned candidate workspace discipline (default: true). */
  readonly forbidProcessCwdFallback?: boolean;
  /** Reject generic placeholder fallback criteria synthesized without real frozen expectations (default: true). */
  readonly forbidGenericFallbackCriteria?: boolean;
}

/**
 * Enforces strict candidate-manifest & frozen-criteria discipline (closing Astra Handoff 2 &
 * Fable T1/T2): rejects `"HEAD"`, placeholder `build:<attemptId>`, `process.cwd()`,
 * `buildCommand: "true"`, invalid web `targetUrl`, and empty/generic criteria with explicit typed
 * blocked reasons (`missing_candidate_manifest` | `missing_frozen_criteria`).
 */
export const validateVerifierCandidateInput = (
  runInput: VerifierRunInput,
  expectedPlatform: CriterionPlatform,
  options?: CandidateValidationOptions,
): CandidateValidationResult => {
  const head = runInput.headRevision.trim();
  if (head.length === 0 || PLACEHOLDER_HEADS.has(head.toLowerCase()) || !COMMIT_SHA_RE.test(head)) {
    return {
      ok: false,
      reason: "missing_candidate_manifest",
      blockedCause: "head_mismatch",
      detail: `Refusing verification without a concrete candidate commit SHA (received headRevision="${runInput.headRevision}").`,
    };
  }

  const buildId = runInput.buildId.trim();
  const isAttemptPlaceholderBuild =
    buildId === `build:${runInput.attemptId}` ||
    buildId.startsWith("build:attempt:") ||
    PLACEHOLDER_BUILD_IDS.has(buildId.toLowerCase());
  if (buildId.length === 0 || isAttemptPlaceholderBuild) {
    return {
      ok: false,
      reason: "missing_candidate_manifest",
      blockedCause: "build_mismatch",
      detail: `Refusing verification without a concrete candidate buildId (received buildId="${runInput.buildId}").`,
    };
  }

  const repoPath = runInput.repoPath.trim();
  const forbidCwd = options?.forbidProcessCwdFallback ?? true;
  if (
    repoPath.length === 0 ||
    repoPath === "." ||
    repoPath === "./" ||
    (forbidCwd && NodePath.resolve(repoPath) === NodePath.resolve(process.cwd()))
  ) {
    return {
      ok: false,
      reason: "missing_candidate_manifest",
      blockedCause: "build_mismatch",
      detail: `Refusing verification without an explicit candidate workspacePath (received repoPath="${runInput.repoPath}").`,
    };
  }

  if (runInput.preset.platform !== expectedPlatform) {
    return {
      ok: false,
      reason: "missing_candidate_manifest",
      blockedCause: "driver_unavailable",
      detail: `Preset platform "${runInput.preset.platform}" does not match runner platform "${expectedPlatform}".`,
    };
  }

  if (runInput.preset.buildCommand.trim() === "true") {
    return {
      ok: false,
      reason: "missing_candidate_manifest",
      blockedCause: "build_mismatch",
      detail: `Refusing placeholder verifier preset "${runInput.preset.presetId}" with buildCommand="true".`,
    };
  }

  if (runInput.preset.platform === "web") {
    const rawUrl = runInput.preset.targetUrl.trim();
    if (rawUrl.length === 0) {
      return {
        ok: false,
        reason: "missing_candidate_manifest",
        blockedCause: "driver_unavailable",
        detail: "Refusing web verification without a concrete preset.targetUrl.",
      };
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          ok: false,
          reason: "missing_candidate_manifest",
          blockedCause: "driver_unavailable",
          detail: `Refusing web verification with disallowed targetUrl scheme "${parsed.protocol}".`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: "missing_candidate_manifest",
        blockedCause: "driver_unavailable",
        detail: `Refusing web verification with invalid targetUrl "${rawUrl}".`,
      };
    }
  }

  const platformCriteria = runInput.criteria.filter(
    (criterion) => criterion.platform === expectedPlatform,
  );
  if (runInput.criteria.length === 0 || platformCriteria.length === 0) {
    return {
      ok: false,
      reason: "missing_frozen_criteria",
      blockedCause: "no_check_executed",
      detail: `Refusing verification with zero frozen ${expectedPlatform} criteria.`,
    };
  }

  const forbidGeneric = options?.forbidGenericFallbackCriteria ?? true;
  if (forbidGeneric) {
    const genericCriterion = platformCriteria.find((criterion) =>
      GENERIC_FALLBACK_CRITERION_RE.test(criterion.expectationText.trim()),
    );
    if (genericCriterion !== undefined) {
      return {
        ok: false,
        reason: "missing_frozen_criteria",
        blockedCause: "no_check_executed",
        detail: `Refusing verification on synthetic fallback criterion "${genericCriterion.criterionId}"; freeze explicit acceptance criteria first.`,
      };
    }
  }

  return {
    ok: true,
    reason: null,
    blockedCause: null,
    detail: null,
  };
};

/**
 * Builds a capture-only non-persisting `VerdictPort` for plugin execution inside `VerifierLauncher`.
 * `VerifierLauncher.launch` submits every observation in the returned `VerifierRunOutput` to the
 * authoritative `VerdictPort`, so using this port inside the plugin guarantees ZERO duplicate
 * verdict writes while keeping real `ArtifactStorePort` proof recording intact.
 */
const makeLauncherCoordinatedVerdictPort = (): VerdictPort["Service"] => {
  const deny = (op: string) =>
    Effect.fail(
      new VerdictPortError({
        reason: "owner_required",
        message: `Verifier runner plugin cannot invoke verdicts.${op}.`,
      }),
    );
  return VerdictPort.of({
    submit: Effect.fn("VerdictPort.submit")(function* (input) {
      const recordedAtMs = input.recordedAtMs ?? (yield* Clock.currentTimeMillis);
      return {
        verdictId: input.verdictId ?? VerdictId.make(`staged:${NodeCrypto.randomUUID()}`),
        criterionId: input.criterionId,
        requestId: input.requestId,
        runId: input.runId,
        attemptId: input.attemptId,
        intentRevision: input.intentRevision,
        pluginName: TrimmedNonEmptyString.make(input.pluginName),
        pluginVersion: TrimmedNonEmptyString.make(input.pluginVersion),
        verdict: !input.executed ? "blocked" : input.verdict,
        executed: input.executed,
        expectedSummary: input.expectedSummary,
        observedSummary: input.observedSummary,
        blockedCause: !input.executed
          ? (input.blockedCause ?? "no_check_executed")
          : (input.blockedCause ?? null),
        waiver: null,
        artifactIds: [...input.artifactIds],
        recordedAtMs,
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      } satisfies VerdictRecord;
    }),
    freezeCriteria: Effect.fn("VerdictPort.freezeCriteria")(() => deny("freezeCriteria")),
    listCriteria: Effect.fn("VerdictPort.listCriteria")(() => deny("listCriteria")),
    grantException: Effect.fn("VerdictPort.grantException")(() => deny("grantException")),
    evaluateRun: Effect.fn("VerdictPort.evaluateRun")(() => deny("evaluateRun")),
    invalidateForSteps: Effect.fn("VerdictPort.invalidateForSteps")(() =>
      deny("invalidateForSteps"),
    ),
  });
};

const makeBlockedRunOutput = (
  manifest: PluginManifest,
  platform: CriterionPlatform,
  runInput: VerifierRunInput,
  ctx: VerifierExecutionContext,
  reason: CandidateValidationFailureReason,
  blockedCause: BlockedCause,
  detail: string,
  recordedAtMs: number,
): ProductionVerifierRunOutput => ({
  pluginName: manifest.name,
  pluginVersion: manifest.version,
  platform,
  headRevision: runInput.headRevision,
  buildId: runInput.buildId,
  templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
  observations: runInput.criteria
    .filter((criterion) => criterion.platform === platform)
    .map((criterion) => ({
      criterionId: criterion.criterionId,
      expected: criterion.expectationText,
      observed: `[${reason}] ${detail}`,
      verdict: "blocked" as const,
      executed: false,
      blockedCause,
      artifactIds: [],
    })),
  recordedAtMs,
  blockedReason: reason,
});

/**
 * Returns a runner that always reports `executed: false`, `verdict: "blocked"`,
 * `blockedCause: "driver_unavailable"` for T2 Honest Failure controls.
 */
const makeUnavailableVerifierRunner = (
  manifest: PluginManifest,
  platform: CriterionPlatform,
  detail?: string,
): VerifierPluginRunner => ({
  manifest,
  run: (runInput, ctx) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((recordedAtMs) =>
        makeBlockedRunOutput(
          manifest,
          platform,
          runInput,
          ctx,
          "driver_unavailable",
          "driver_unavailable",
          detail ??
            `Verifier driver for ${manifest.name} is disabled or unavailable on this worker.`,
          recordedAtMs,
        ),
      ),
    ),
});

const resolveBoundSecrets = (
  secretBindings: Readonly<Record<string, string>>,
  secretResolver?: (secretRef: string) => string | undefined,
): Readonly<Record<string, string>> => {
  if (secretResolver === undefined) return {};
  const resolved: Record<string, string> = {};
  for (const [secretName, secretRef] of Object.entries(secretBindings)) {
    const value = secretResolver(secretRef);
    if (value !== undefined) {
      resolved[secretName] = value;
    }
  }
  return resolved;
};

export interface ProductionWebRunnerOptions {
  readonly browserDriver?: WebBrowserDriver["Service"];
  readonly accountProvider?: WebAccountProvider["Service"];
  readonly targetInspector?: WebTargetInspector["Service"];
  /** When no custom `browserDriver` is provided, defaults to `true` (Playwright Chromium). */
  readonly preferPlaywright?: boolean;
  /** When `true` (default), automatically verifies & serves the candidate's immutable build output dir on `127.0.0.1:0` when present (`H-8`). */
  readonly serveImmutableBuildDir?: boolean;
  /** Relative build output directory inside the leased worktree (default: `"dist"`). */
  readonly buildOutputDir?: string;
  /** When `true`, executes the validated preset `buildCommand` inside the leased worktree if the build output dir is not yet populated (`H-8`). */
  readonly runPresetBuildCommand?: boolean;
  readonly evaluator?: WebCriterionEvaluator;
  readonly markEvaluator?: WebMarkEvaluator;
  readonly marksResolver?: (
    runInput: VerifierRunInput,
  ) => ReadonlyArray<WebAnnotationMark> | undefined;
}

export interface ProductionIosRunnerOptions {
  readonly simulatorDriver?: IosSimulatorDriver["Service"];
  readonly accountProvider?: IosAccountProvider["Service"];
  readonly targetInspector?: IosAppTargetInspector["Service"];
  readonly simctlOptions?: SimctlIosSimulatorDriverOptions;
  readonly evaluator?: IosCriterionEvaluator;
  readonly markEvaluator?: IosMarkEvaluator;
  readonly marksResolver?: (
    runInput: VerifierRunInput,
  ) => ReadonlyArray<IosAnnotationMark> | undefined;
}

export interface ProductionAndroidRunnerOptions {
  readonly emulatorDriver?: AndroidEmulatorDriver["Service"];
  readonly targetInspector?: AndroidApkTargetInspector["Service"];
  readonly evaluator?: AndroidCriterionEvaluator;
}

export interface ProductionVerifierRunnersOptions {
  /** Enable `factory.verifier.web` runner (default: true). */
  readonly enableWeb?: boolean;
  /** Enable `factory.verifier.ios` runner (default: true). */
  readonly enableIos?: boolean;
  /** Enable `factory.verifier.android` runner (default: true). */
  readonly enableAndroid?: boolean;
  /**
   * How disabled platforms behave:
   * - `"omit"` (default): omitted from `verifierRunners` & `byPluginName` so `B2Runtime` produces `driver_unavailable`.
   * - `"blocked_runner"`: emits an explicit `driver_unavailable` runner entry.
   */
  readonly disabledBehavior?: "omit" | "blocked_runner";
  /** Optional secret resolver mapping binding refs -> runtime secret values (never ambient publication tokens). */
  readonly secretResolver?: (secretRef: string) => string | undefined;
  readonly validation?: CandidateValidationOptions;
  readonly web?: ProductionWebRunnerOptions;
  readonly ios?: ProductionIosRunnerOptions;
  readonly android?: ProductionAndroidRunnerOptions;
}

export interface ProductionVerifierRunners {
  /** Concrete verifier runners keyed by plugin name (`factory.verifier.web`, `factory.verifier.ios`, `factory.verifier.android`). */
  readonly byPluginName: Readonly<Partial<Record<VerifierPluginId, VerifierPluginRunner>>>;
  /** Ordered array ready to pass directly into `B2Runtime.layerWith({ verifierRunners })`. */
  readonly verifierRunners: ReadonlyArray<VerifierPluginRunner>;
  /** Lookup helper by plugin name. */
  readonly get: (pluginName: string) => VerifierPluginRunner | undefined;
}

const ALLOWED_WEB_BUILD_BINARIES = new Set(["pnpm", "npm", "yarn", "bun", "npx", "node", "vite"]);
const SHELL_META_RE = /[;&|`$<>()\\\n\r]/;
const WEB_BUILD_TIMEOUT_MS = 180_000;

const parseSafeBuildArgv = (
  command: string,
): { readonly binary: string; readonly args: ReadonlyArray<string> } | null => {
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed === "true" || SHELL_META_RE.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split(/\s+/).filter((part) => part.length > 0);
  const binary = parts[0];
  if (binary === undefined || !ALLOWED_WEB_BUILD_BINARIES.has(binary)) {
    return null;
  }
  return { binary, args: parts.slice(1) };
};

const buildWebBuildEnv = (repoPath: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: repoPath,
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  NODE_ENV: "production",
  CI: "1",
});

const runValidatedPresetBuild = (
  repoPath: string,
  buildCommand: string,
): Effect.Effect<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> => {
  const parsed = parseSafeBuildArgv(buildCommand);
  if (parsed === null) {
    return Effect.succeed({
      ok: false as const,
      detail: `Refusing unsafe or unsupported preset buildCommand "${buildCommand}".`,
    });
  }
  const env = buildWebBuildEnv(repoPath);
  return Effect.callback((resume) => {
    const child = NodeChildProcess.execFile(
      parsed.binary,
      [...parsed.args],
      {
        cwd: repoPath,
        env,
        timeout: WEB_BUILD_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, _stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ ok: true as const }));
          return;
        }
        resume(
          Effect.succeed({
            ok: false as const,
            detail: `Preset buildCommand "${buildCommand}" failed: ${(stderr ?? error.message).trim().slice(0, 500)}`,
          }),
        );
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });
};

const makeWebVerifierRunner = (options: ProductionVerifierRunnersOptions): VerifierPluginRunner => {
  const webOpts = options.web ?? {};
  const browserDriver =
    webOpts.browserDriver ??
    (webOpts.preferPlaywright === false
      ? makeHttpDomWebBrowserDriver()
      : makePlaywrightWebBrowserDriver());
  const accountProvider = webOpts.accountProvider ?? makeLiveWebAccountProvider();
  const inspectorLayer =
    webOpts.targetInspector !== undefined
      ? Layer.succeed(WebTargetInspector, webOpts.targetInspector)
      : layerLiveWebTargetInspector;

  return {
    manifest: WEB_VERIFIER_MANIFEST,
    run: Effect.fn("VerifierRunnerFactory.web.run")(function* (runInput, ctx) {
      const recordedAtMs = yield* Clock.currentTimeMillis;
      const validation = validateVerifierCandidateInput(runInput, "web", options.validation);
      if (!validation.ok) {
        return makeBlockedRunOutput(
          WEB_VERIFIER_MANIFEST,
          "web",
          runInput,
          ctx,
          validation.reason ?? "missing_candidate_manifest",
          validation.blockedCause ?? "build_mismatch",
          validation.detail ?? "Candidate manifest validation failed.",
          recordedAtMs,
        );
      }

      let candidateBuildDir: string | undefined;
      let candidateBuildDigest: string | undefined;
      let didRunCleanBuild = false;
      if (webOpts.serveImmutableBuildDir !== false) {
        const presetRecord = runInput.preset as unknown as Record<string, unknown>;
        const rawOutputDir =
          typeof presetRecord.buildOutputDir === "string" &&
          presetRecord.buildOutputDir.trim().length > 0
            ? presetRecord.buildOutputDir.trim()
            : webOpts.buildOutputDir?.trim() || "dist";
        const resolvedRepoRoot = NodePath.resolve(runInput.repoPath);
        const resolvedBuildDir = NodePath.resolve(resolvedRepoRoot, rawOutputDir);
        const isContained =
          resolvedBuildDir !== resolvedRepoRoot &&
          resolvedBuildDir.startsWith(`${resolvedRepoRoot}${NodePath.sep}`);

        if (!isContained) {
          return makeBlockedRunOutput(
            WEB_VERIFIER_MANIFEST,
            "web",
            runInput,
            ctx,
            "missing_candidate_build",
            "build_mismatch",
            `Candidate build output directory "${rawOutputDir}" escapes candidate workspace root.`,
            recordedAtMs,
          );
        }

        // H-8: When runPresetBuildCommand is enabled and buildCommand is configured (non-"true"),
        // ALWAYS clean stale build output and execute the build command cleanly on the candidate worktree!
        if (
          webOpts.runPresetBuildCommand === true &&
          runInput.preset.buildCommand.trim().length > 0 &&
          runInput.preset.buildCommand.trim() !== "true"
        ) {
          yield* Effect.try({
            try: () => {
              if (NodeFS.existsSync(resolvedBuildDir)) {
                NodeFS.rmSync(resolvedBuildDir, { recursive: true, force: true });
              }
            },
            catch: () => null,
          }).pipe(Effect.ignore);

          const buildRes = yield* runValidatedPresetBuild(
            resolvedRepoRoot,
            runInput.preset.buildCommand,
          );
          if (!buildRes.ok) {
            return makeBlockedRunOutput(
              WEB_VERIFIER_MANIFEST,
              "web",
              runInput,
              ctx,
              "missing_candidate_build",
              "build_mismatch",
              buildRes.detail,
              recordedAtMs,
            );
          }
          didRunCleanBuild = true;
        }

        const digestInfo = yield* Effect.tryPromise({
          try: () => computeBuildDirectoryDigest(resolvedBuildDir),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));

        // H-8: Never silently fall back to static preset.targetUrl when serveImmutableBuildDir is enabled!
        if (digestInfo === null) {
          return makeBlockedRunOutput(
            WEB_VERIFIER_MANIFEST,
            "web",
            runInput,
            ctx,
            "missing_candidate_build",
            "build_mismatch",
            `missing_candidate_build: Candidate build directory "${rawOutputDir}" is missing or empty in ${resolvedRepoRoot}; refusing fallback to preset.targetUrl.`,
            recordedAtMs,
          );
        }

        candidateBuildDir = resolvedBuildDir;
        candidateBuildDigest = digestInfo.digest;
      }

      const effectiveInspectorLayer =
        webOpts.targetInspector !== undefined
          ? inspectorLayer
          : Layer.effect(
              WebTargetInspector,
              Effect.gen(function* () {
                const live = yield* WebTargetInspector;
                return {
                  inspectTarget: Effect.fn("VerifierRunnerFactory.web.inspectTarget")(
                    function* (inspectInput) {
                      const actual = yield* live.inspectTarget(inspectInput);
                      // N-3: When the candidate manifest carried a git-derived `build:` ID (prior
                      // to web dist/ build) and the verifier just cleanly built dist/ at the exact
                      // verified HEAD, bind the clean build to the manifest buildId. Explicit
                      // `web-build:` manifest IDs continue to require exact dist digest equality.
                      if (
                        didRunCleanBuild &&
                        actual.buildId.length > 0 &&
                        actual.headRevision === runInput.headRevision &&
                        runInput.buildId.startsWith("build:")
                      ) {
                        return {
                          headRevision: actual.headRevision,
                          buildId: runInput.buildId,
                        };
                      }
                      return actual;
                    },
                  ),
                };
              }),
            ).pipe(Layer.provide(inspectorLayer));

      const secrets = resolveBoundSecrets(ctx.secretBindings, options.secretResolver);
      const marks = webOpts.marksResolver?.(runInput);
      const pluginLayer = layerWebVerifierPlugin.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ArtifactStorePort, ctx.artifacts),
            Layer.succeed(VerdictPort, makeLauncherCoordinatedVerdictPort()),
            Layer.succeed(WebBrowserDriver, browserDriver),
            Layer.succeed(WebAccountProvider, accountProvider),
            effectiveInspectorLayer,
          ),
        ),
      );

      const output = yield* Effect.gen(function* () {
        const plugin = yield* WebVerifierPlugin;
        return yield* plugin.verify({
          ...runInput,
          secrets,
          ...(webOpts.evaluator !== undefined ? { evaluator: webOpts.evaluator } : {}),
          ...(candidateBuildDir !== undefined ? { candidateBuildDir } : {}),
          ...(candidateBuildDigest !== undefined ? { candidateBuildDigest } : {}),
          ...(marks !== undefined ? { marks } : {}),
          ...(webOpts.markEvaluator !== undefined ? { markEvaluator: webOpts.markEvaluator } : {}),
        });
      }).pipe(
        Effect.provide(pluginLayer),
        Effect.mapError(
          (err) =>
            new VerifierLauncherError({
              reason: "runner_failed",
              message: `WebVerifierPlugin failed (${err.reason}): ${err.message}`,
            }),
        ),
      );

      return {
        ...output,
        templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
      };
    }),
  };
};

const makeIosVerifierRunner = (options: ProductionVerifierRunnersOptions): VerifierPluginRunner => {
  const iosOpts = options.ios ?? {};
  const simulatorDriver =
    iosOpts.simulatorDriver ?? makeSimctlIosSimulatorDriver(iosOpts.simctlOptions);
  const accountProvider = iosOpts.accountProvider ?? makeLiveIosAccountProvider();
  const inspectorLayer =
    iosOpts.targetInspector !== undefined
      ? Layer.succeed(IosAppTargetInspector, iosOpts.targetInspector)
      : layerLiveIosAppTargetInspector;

  return {
    manifest: IOS_VERIFIER_MANIFEST,
    run: Effect.fn("VerifierRunnerFactory.ios.run")(function* (runInput, ctx) {
      const recordedAtMs = yield* Clock.currentTimeMillis;
      const validation = validateVerifierCandidateInput(runInput, "ios", options.validation);
      if (!validation.ok) {
        return makeBlockedRunOutput(
          IOS_VERIFIER_MANIFEST,
          "ios",
          runInput,
          ctx,
          validation.reason ?? "missing_candidate_manifest",
          validation.blockedCause ?? "build_mismatch",
          validation.detail ?? "Candidate manifest validation failed.",
          recordedAtMs,
        );
      }

      const secrets = resolveBoundSecrets(ctx.secretBindings, options.secretResolver);
      const marks = iosOpts.marksResolver?.(runInput);
      const pluginLayer = layerIosVerifierPlugin.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ArtifactStorePort, ctx.artifacts),
            Layer.succeed(VerdictPort, makeLauncherCoordinatedVerdictPort()),
            Layer.succeed(IosSimulatorDriver, simulatorDriver),
            Layer.succeed(IosAccountProvider, accountProvider),
            inspectorLayer,
          ),
        ),
      );

      const output = yield* Effect.gen(function* () {
        const plugin = yield* IosVerifierPlugin;
        return yield* plugin.verify({
          ...runInput,
          secrets,
          ...(iosOpts.evaluator !== undefined ? { evaluator: iosOpts.evaluator } : {}),
          ...(marks !== undefined ? { marks } : {}),
          ...(iosOpts.markEvaluator !== undefined ? { markEvaluator: iosOpts.markEvaluator } : {}),
        });
      }).pipe(
        Effect.provide(pluginLayer),
        Effect.mapError(
          (err) =>
            new VerifierLauncherError({
              reason: "runner_failed",
              message: `IosVerifierPlugin failed (${err.reason}): ${err.message}`,
            }),
        ),
      );

      return {
        ...output,
        templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
      };
    }),
  };
};

const makeAndroidVerifierRunner = (
  options: ProductionVerifierRunnersOptions,
): VerifierPluginRunner => {
  const androidOpts = options.android ?? {};
  const emulatorDriver = androidOpts.emulatorDriver ?? makeAdbAndroidEmulatorDriver();
  const inspectorLayer =
    androidOpts.targetInspector !== undefined
      ? Layer.succeed(AndroidApkTargetInspector, androidOpts.targetInspector)
      : layerLiveAndroidApkTargetInspector;

  return {
    manifest: ANDROID_VERIFIER_MANIFEST,
    run: Effect.fn("VerifierRunnerFactory.android.run")(function* (runInput, ctx) {
      const recordedAtMs = yield* Clock.currentTimeMillis;
      const validation = validateVerifierCandidateInput(runInput, "android", options.validation);
      if (!validation.ok) {
        return makeBlockedRunOutput(
          ANDROID_VERIFIER_MANIFEST,
          "android",
          runInput,
          ctx,
          validation.reason ?? "missing_candidate_manifest",
          validation.blockedCause ?? "build_mismatch",
          validation.detail ?? "Candidate manifest validation failed.",
          recordedAtMs,
        );
      }

      const pluginLayer = layerAndroidVerifierPlugin.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ArtifactStorePort, ctx.artifacts),
            Layer.succeed(VerdictPort, makeLauncherCoordinatedVerdictPort()),
            Layer.succeed(AndroidEmulatorDriver, emulatorDriver),
            inspectorLayer,
          ),
        ),
      );

      const output = yield* Effect.gen(function* () {
        const plugin = yield* AndroidVerifierPlugin;
        return yield* plugin.verify({
          ...runInput,
          ...(androidOpts.evaluator !== undefined ? { evaluator: androidOpts.evaluator } : {}),
        });
      }).pipe(
        Effect.provide(pluginLayer),
        Effect.mapError(
          (err) =>
            new VerifierLauncherError({
              reason: "runner_failed",
              message: `AndroidVerifierPlugin failed (${err.reason}): ${err.message}`,
            }),
        ),
      );

      return {
        ...output,
        templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
      };
    }),
  };
};

/**
 * Builds candidate-bound verifier runners (`web`, `ios`, `android`) for `B2Runtime.layerWith`.
 * Enforces strict manifest/criteria validation, per-platform enable flags for T2 Honest Failure,
 * and single-write verdict coordination with `VerifierLauncher`.
 */
export const makeProductionVerifierRunners = (
  options: ProductionVerifierRunnersOptions = {},
): ProductionVerifierRunners => {
  const enableWeb = options.enableWeb ?? true;
  const enableIos = options.enableIos ?? true;
  const enableAndroid = options.enableAndroid ?? true;
  const disabledBehavior = options.disabledBehavior ?? "omit";

  const byPluginName: Partial<Record<VerifierPluginId, VerifierPluginRunner>> = {};
  const list: Array<VerifierPluginRunner> = [];

  const attach = (
    enabled: boolean,
    pluginId: VerifierPluginId,
    manifest: PluginManifest,
    platform: CriterionPlatform,
    build: () => VerifierPluginRunner,
  ) => {
    if (enabled) {
      const runner = build();
      byPluginName[pluginId] = runner;
      list.push(runner);
    } else if (disabledBehavior === "blocked_runner") {
      const runner = makeUnavailableVerifierRunner(manifest, platform);
      byPluginName[pluginId] = runner;
      list.push(runner);
    }
  };

  attach(enableWeb, WEB_VERIFIER_PLUGIN_NAME, WEB_VERIFIER_MANIFEST, "web", () =>
    makeWebVerifierRunner(options),
  );
  attach(enableIos, IOS_VERIFIER_PLUGIN_NAME, IOS_VERIFIER_MANIFEST, "ios", () =>
    makeIosVerifierRunner(options),
  );
  attach(enableAndroid, ANDROID_VERIFIER_PLUGIN_NAME, ANDROID_VERIFIER_MANIFEST, "android", () =>
    makeAndroidVerifierRunner(options),
  );

  return {
    byPluginName,
    verifierRunners: list,
    get: (pluginName: string) => byPluginName[pluginName as VerifierPluginId],
  };
};

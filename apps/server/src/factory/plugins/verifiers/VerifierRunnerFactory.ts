// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/crypto/fs/path to run validated preset builds, synthesize capture IDs, and resolve candidate dist/ dirs.
import { resolveGit, gitEnvironment } from "../../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  ArtifactId,
  Sha256Hex,
  VerdictId,
  type BlockedCause,
  type CriterionPlatform,
  type VerdictRecord,
} from "@t3tools/contracts/factoryEvidence";
import {
  matchesWebSteps,
  parsePersonLook,
  parseWebExpectation,
} from "@t3tools/contracts/factoryIdeation";
import type {
  WebVerifierPresetConfig,
  PluginManifest,
  VerifierCriterionObservation,
  VerifierRunInput,
  VerifierRunOutput,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { makeGradleStore } from "./GradleStore.ts";

import {
  ensureCandidateDirectory,
  isolationFailure,
  launchStatus,
  killCandidate,
  isolationAvailable,
  isolationProblem,
  isolationName,
  isolatedCommand,
  runIsolated,
} from "../../verification/CandidateIsolation.ts";
import type { IdeationEngine, ScreenshotAnnotationRecord } from "../../ideation/IdeationEngine.ts";
import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort, VerdictPortError } from "../../evidence/verdicts/VerdictPort.ts";
import {
  VerifierLauncherError,
  type VerifierExecutionContext,
  type VerifierPluginRunner,
} from "../host/VerifierLauncher.ts";
import {
  darwinUserTempDir,
  removeSwiftPmLocksUnder,
  LSOF_BIN,
  androidSdkFolder,
  lsofListenerArgs,
  BUILD_OUTPUT_STOP_BYTES,
  buildFailureCause,
  expoRecipeCommands,
  fileOutsideCheckout,
  hostAndroidAbi,
  hostSimulatorArch,
  ANDROID_DEBUG_BUNDLE_INIT_SCRIPT,
  configureIosDebugBundle,
  keepReusableBuild,
  makeMobileBuildReuse,
  mobileProjectKey,
  mobileBuildReuseKey,
  type MobileBuildReuse,
  parseMobileBuildCommand,
  pinsNodeVersion,
  setViteNodeMode,
  type ReusableBuild,
  restoreReusableBuild,
  reusedBuildLog,
  parsePnpmWorkspace,
  pnpmAllowedBuilds,
  privateRegistryNpmrc,
  parsePackageFile,
  registryTokenExposure,
  REGISTRY_INSTALL_ENV,
  REGISTRY_TOKEN_SECRET,
  reservedBuildEnvNames,
  buildFailureHighlights,
  makeBuildLog,
  scrubBuildOutput,
  scrubBuildText,
  singleListenerPid,
  type FreshMobileBuild,
  type MobileBuildRecipe,
} from "./MobileBuild.ts";
import {
  copyPlainSite,
  isPlainSite,
  plainSiteNote,
  plainSiteRefusal,
  webOutputDir,
} from "./PlainSite.ts";
import { parseButtonAction, recordedScreenText, type ScreenText } from "./VerifierAssertions.ts";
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
import { readApkPackageName } from "./android/ApkManifest.ts";
import { ANDROID_VERIFIER_MANIFEST, ANDROID_VERIFIER_PLUGIN_NAME } from "./android/manifest.ts";
import { devicePaths, nodeDeviceHost, startWdaOnDemand } from "../../devices/MobileDevices.ts";
import { readInfoPlistStrings } from "./ios/InfoPlist.ts";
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
  type WebMarkDisposition,
  type WebMarkEvaluator,
} from "./web/WebVerifierPlugin.ts";
import { DROPPED_URL, redactUrl } from "../../evidence/HttpDiagnostics.ts";

export type VerifierPluginId =
  | typeof WEB_VERIFIER_PLUGIN_NAME
  | typeof IOS_VERIFIER_PLUGIN_NAME
  | typeof ANDROID_VERIFIER_PLUGIN_NAME;

export type CandidateValidationFailureReason =
  | "missing_candidate_manifest"
  | "missing_candidate_build"
  | "missing_frozen_criteria"
  | "unsupported_scenario"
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

  if (runInput.preset.buildCommand?.trim() === "true") {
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
  artifactIdsFor: (criterionId: string) => ReadonlyArray<ArtifactId> = () => [],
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
      artifactIds: [...artifactIdsFor(criterion.criterionId)],
    })),
  recordedAtMs,
  blockedReason: reason,
});

/**
 * Returns a runner that always reports `executed: false`, `verdict: "blocked"`,
 * `blockedCause: "driver_unavailable"` for T2 Honest Failure controls.
 */
export const makeUnavailableVerifierRunner = (
  manifest: PluginManifest,
  platform: CriterionPlatform,
  reviewStore: ProductionVerifierRunnersOptions["reviewStore"],
): VerifierPluginRunner => ({
  manifest,
  run: Effect.fn("VerifierRunnerFactory.unavailable")(function* (runInput, ctx) {
    const detail = `Verifier driver for ${manifest.name} is disabled or unavailable on this worker.`;
    const review = yield* pendingReview(reviewStore, runInput, ctx);
    if (review) yield* review.record([], ctx.verifyAuthority, detail);
    return makeBlockedRunOutput(
      manifest,
      platform,
      runInput,
      ctx,
      "driver_unavailable",
      "driver_unavailable",
      detail,
      yield* Clock.currentTimeMillis,
    );
  }),
});

const resolveBoundSecrets = (
  secretBindings: Readonly<Record<string, string>>,
  projectId: string,
  secretResolver?: (secretRef: string, projectId: string) => string | undefined,
): Readonly<Record<string, string>> => {
  if (secretResolver === undefined) return {};
  const resolved: Record<string, string> = {};
  for (const [secretName, secretRef] of Object.entries(secretBindings)) {
    const value = secretResolver(secretRef, projectId);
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
  /** When enabled, build from a disposable checkout of the manifest commit, never from builder files. */
  readonly runPresetBuildCommand?: boolean;
  readonly onVerifiedBuild?: (input: {
    readonly projectId: string;
    readonly preset: WebVerifierPresetConfig;
    readonly route: string;
    readonly requestId: string;
    readonly runId: string;
    readonly headRevision: string;
    readonly buildId: string;
    readonly buildDir: string;
    readonly buildDigest: string;
  }) => Effect.Effect<void, VerifierLauncherError>;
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
  readonly reviewStore?: Pick<
    IdeationEngine["Service"],
    "listScreenshotAnnotations" | "recordAnnotationDispositions" | "getSessionByRequest"
  >;
  /** Reads the proof a reviewer marked; the isolated verifier itself may only record. */
  readonly reviewProof?: Pick<ArtifactStorePort["Service"], "get" | "listByRequest" | "readBytes">;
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
  /**
   * Optional secret resolver mapping binding refs -> runtime secret values (never ambient
   * publication tokens). It is given the run's project, so it can refuse another project's ref.
   */
  readonly secretResolver?: (secretRef: string, projectId: string) => string | undefined;
  readonly validation?: CandidateValidationOptions;
  readonly web?: ProductionWebRunnerOptions;
  readonly ios?: ProductionIosRunnerOptions;
  readonly android?: ProductionAndroidRunnerOptions;
  /** Factory-owned storage for finished apps eligible for same-head reuse. */
  readonly mobileToolCacheDir?: string;
  /**
   * The server's data folder. When it holds a simulator and a WebDriverAgent build that
   * `anduril factory devices` made, the iOS verifier starts that WebDriverAgent if it is not up.
   */
  readonly deviceBaseDir?: string;
}

export interface ProductionVerifierRunners {
  /** Concrete verifier runners keyed by plugin name (`factory.verifier.web`, `factory.verifier.ios`, `factory.verifier.android`). */
  readonly byPluginName: Readonly<Partial<Record<VerifierPluginId, VerifierPluginRunner>>>;
  /** Ordered array ready to pass directly into `B2Runtime.layerWith({ verifierRunners })`. */
  readonly verifierRunners: ReadonlyArray<VerifierPluginRunner>;
  /** Lookup helper by plugin name. */
  readonly get: (pluginName: string) => VerifierPluginRunner | undefined;
}

const ALLOWED_WEB_BUILD_BINARIES = new Set(["pnpm", "npm", "yarn", "bun", "node", "vite"]);
const SHELL_META_RE = /[\0;&|`$<>()\\\n\r]/;
export const WEB_BUILD_OUTPUT_BYTES = 8 * 1024 * 1024;
const WEB_BUILD_TIMEOUT_MS = 180_000;

export const parseWebBuildCommand = (
  command: string,
): {
  readonly binary: string;
  readonly args: ReadonlyArray<string>;
  readonly restore: boolean;
} | null => {
  const trimmed = command.trim();
  // Recognize one locked recipe. Neither step is passed to a shell.
  if (trimmed === "npm ci && npm run build") {
    return { binary: "npm", args: ["run", "build"], restore: true };
  }
  if (
    SHELL_META_RE.test(trimmed) ||
    /^(npm|pnpm|yarn|bun)\s+(i|ci|install|add|exec|dlx|x)(\s|$)/.test(trimmed)
  ) {
    return null;
  }
  const parts = trimmed.split(/\s+/).filter((part) => part.length > 0);
  const binary = parts[0];
  if (binary === undefined || !ALLOWED_WEB_BUILD_BINARIES.has(binary)) {
    return null;
  }
  return { binary, args: parts.slice(1), restore: false };
};

export const buildWebBuildEnv = (repoPath: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: repoPath,
  TMPDIR: repoPath,
  TZ: "UTC",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  NODE_ENV: "production",
  CI: "1",
});

// Only fixed program names from the verifier parser reach the launcher. Never run a
// project command, load a project manifest or restore dependencies during setup.
async function checkTool(binary: string, repo?: string) {
  let root: string | undefined;
  let current = "node";
  try {
    root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "build-tool-"));
    const base = await NodeFS.promises.realpath(root);
    for (const program of new Set(["node", binary])) {
      current = program;
      const checkout = NodePath.join(base, program);
      const home = NodePath.join(base, program + "-home");
      await NodeFS.promises.mkdir(checkout);
      await NodeFS.promises.mkdir(home);
      const result = await runIsolated(
        {
          checkout,
          cwd: checkout,
          env: buildWebBuildEnv(home),
          binary: program,
          args: ["--version"],
          ...(repo
            ? {
                pinSource: {
                  root: repo,
                  missing: (tool, version) => {
                    current = tool + " " + version;
                  },
                },
              }
            : {}),
        },
        5000,
        16 * 1024,
        AbortSignal.timeout(5000),
      );
      if (result.code !== 0 || result.limited) return program;
    }
    return undefined;
  } catch {
    return current;
  } finally {
    if (root)
      await NodeFS.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

const toolChecks = new Map<string, { expires: number; result: ReturnType<typeof checkTool> }>();
export function webBuildToolProblem(command: string, cached = false, repo?: string) {
  const binary = isPlainSite(command) ? "node" : parseWebBuildCommand(command)?.binary;
  if (!binary) return Promise.resolve("node");
  const key = JSON.stringify([binary, repo]);
  const previous = toolChecks.get(key);
  if (cached && previous && performance.now() < previous.expires) return previous.result;
  const result = checkTool(binary, repo).then(async (problem) =>
    problem && !(await isolationAvailable(repo)) ? isolationProblem : problem,
  );
  for (const [id, entry] of toolChecks)
    if (entry.expires <= performance.now()) toolChecks.delete(id);
  toolChecks.set(key, { expires: performance.now() + 15_000, result });
  return result;
}

// HEAD by itself says nothing about the source files in a mutable builder workspace.
// A shallow transport clone keeps the builder object store out of the checkout.
// Keep the checkout until the verified preview has been staged, even on cancellation.
export const snapshotCandidate = Effect.fn("VerifierRunnerFactory.snapshotCandidate")(function* (
  repoPath: string,
  revision: string,
  parent = NodeOS.tmpdir(),
  sourceKind: "head" | "base" = "head",
) {
  const platform = yield* HostProcess.Platform;
  const root = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        NodeFS.promises.mkdtemp(
          NodePath.join(
            parent,
            parent === NodeOS.tmpdir() ? `factory-web-proof-${process.pid}-` : "factory-web-proof-",
          ),
        ),
      catch: () => null,
    }),
    (path) =>
      Effect.tryPromise({
        try: async () => {
          // Runs while the checkout is still there: the locks are found by the files they lock.
          const tempDir = await darwinUserTempDir(platform);
          if (tempDir) await removeSwiftPmLocksUnder(path, tempDir).catch(() => []);
          await NodeFS.promises.rm(path, { recursive: true, force: true, maxRetries: 3 });
        },
        catch: () => null,
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not remove temporary verification checkout", { path }),
        ),
      ),
  );
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const snapshot = NodePath.join(root, "candidate");
      await NodeFS.promises.mkdir(NodePath.join(root, "home"));
      const gitPath = resolveGit([repoPath], { writable: [root] });
      const git = async (cwd: string, args: string[]) =>
        NodeUtil.promisify(NodeChildProcess.execFile)(
          gitPath,
          ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
          {
            cwd,
            env: {
              ...buildWebBuildEnv(root),
              ...gitEnvironment,
              GIT_ALLOW_PROTOCOL: "file",
            },
            signal,
            timeout: 30_000,
            encoding: "utf8",
          },
        );
      const source = await NodeFS.promises.realpath(repoPath);
      if (sourceKind === "base") {
        if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Expected a pinned base commit");
        await git(root, ["init", "--quiet", "--", snapshot]);
        await git(snapshot, ["fetch", "--quiet", "--depth=1", "--no-tags", "--", source, revision]);
        await git(snapshot, ["checkout", "--quiet", "--detach", revision, "--"]);
      } else {
        const { stdout } = await git(source, ["rev-parse", "HEAD"]);
        if (stdout.trim() !== revision) throw new Error("Candidate HEAD changed");
        await git(root, [
          "clone",
          "--quiet",
          "--no-local",
          "--depth=1",
          "--no-tags",
          "--no-checkout",
          "--",
          source,
          snapshot,
        ]);
        await git(snapshot, ["checkout", "--quiet", "--detach", revision, "--"]);
        await git(snapshot, ["remote", "remove", "origin"]);
      }
      return await NodeFS.promises.realpath(snapshot);
    },
    catch: () => null,
  });
});

interface BuildStepFailure {
  readonly status: "failed" | "blocked";
  readonly detail: string;
}

const blockedStep = (detail: string): BuildStepFailure => ({ status: "blocked", detail });

const runBuildStep = (
  repoPath: string,
  binary: string,
  args: readonly string[],
  restoring: boolean,
  original: string,
): Effect.Effect<BuildStepFailure | null> =>
  Effect.promise(async (signal): Promise<BuildStepFailure | null> => {
    const result = await runIsolated(
      {
        checkout: repoPath,
        original,
        cwd: repoPath,
        binary,
        args,
        install: restoring,
        env: buildWebBuildEnv(NodePath.join(NodePath.dirname(repoPath), "home")),
      },
      restoring ? 60_000 : WEB_BUILD_TIMEOUT_MS,
      WEB_BUILD_OUTPUT_BYTES,
      signal,
    ).catch((error: unknown) => ({ problem: isolationFailure(error) }));
    if ("problem" in result) return blockedStep(result.problem);
    const stage = restoring ? "Dependency restore" : "Web build";
    if (result.limited)
      return blockedStep(
        `${stage} exceeded the worker time or output limit. Reduce output and check for stalled commands.`,
      );
    if (result.code === 0) return null;
    const log = result.output;
    const fail = (detail: string, status: BuildStepFailure["status"] = "blocked") => ({
      status,
      detail,
    });
    if (restoring) {
      return fail(
        /in sync|EUSAGE|Invalid:|Missing:/.test(log)
          ? "Dependency restore failed. Regenerate package-lock.json from package.json and commit both together."
          : "Dependency restore failed. Check the locked packages and worker registry access. Install scripts are disabled.",
      );
    }
    if (
      result.code !== 126 &&
      result.code !== 127 &&
      /MODULE_NOT_FOUND|Cannot find (module|package)|could not resolve/i.test(log)
    )
      return fail(
        "Build dependency unavailable. Commit package.json and package-lock.json and use npm ci && npm run build. Builder node_modules are excluded.",
      );
    const output = scrubBuildOutput(log, { env: process.env, home: NodeOS.homedir() }, 20).slice(
      -4096,
    );
    return fail(
      `Web build failed (exit ${result.code ?? "unknown"}). Reproduce the preset in a clean checkout of the pinned commit.` +
        (output ? "\n" + output : ""),
      "failed",
    );
  });

export const restoreWebDependencies = Effect.fn("VerifierRunnerFactory.restoreWebDependencies")(
  function* (repoPath: string, original: string) {
    for (const name of ["package.json", "package-lock.json"]) {
      const regular = yield* Effect.promise(() =>
        NodeFS.promises.lstat(NodePath.join(repoPath, name)).then(
          (stat) => stat.isFile(),
          () => false,
        ),
      );
      if (!regular)
        return blockedStep(
          `Dependency restore requires a committed ${name} file in the project root. Commit it and rebuild.`,
        );
    }
    return yield* runBuildStep(
      repoPath,
      "npm",
      ["ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
      true,
      original,
    );
  },
);
const runValidatedPresetBuild = Effect.fn("VerifierRunnerFactory.runValidatedPresetBuild")(
  function* (repoPath: string, buildCommand: string, outputDir: string, original: string) {
    if (isPlainSite(buildCommand)) {
      if (!(yield* Effect.promise(() => isolationAvailable(original))))
        return blockedStep(isolationProblem);
      return yield* Effect.tryPromise({
        try: (signal) => copyPlainSite(repoPath, outputDir, signal),
        catch: () => null,
      }).pipe(
        Effect.map((site) =>
          "reason" in site
            ? blockedStep(plainSiteRefusal(site))
            : { status: "passed" as const, note: plainSiteNote(site) },
        ),
        Effect.orElseSucceed(() =>
          blockedStep("Could not copy the committed website files. Run the check again."),
        ),
      );
    }
    const parsed = parseWebBuildCommand(buildCommand);
    if (!parsed) {
      return blockedStep(
        "Unsupported build command. Use a single build command or npm ci && npm run build for locked dependencies.",
      );
    }
    if (!(yield* Effect.promise(() => isolationAvailable(original))))
      return blockedStep(isolationProblem);
    if (parsed.restore) {
      const failure = yield* restoreWebDependencies(repoPath, original);
      if (failure) return failure;
      if (
        yield* Effect.promise(() =>
          NodeFS.promises.lstat(outputDir).then(
            () => true,
            (err: NodeJS.ErrnoException) => err.code !== "ENOENT",
          ),
        )
      ) {
        return blockedStep(
          "Dependency restore populated the build output. Choose an unused output directory and rebuild.",
        );
      }
    }
    const failure = yield* runBuildStep(repoPath, parsed.binary, parsed.args, false, original);
    return (
      failure ?? {
        status: "passed" as const,
        note:
          `Build: ${isolationName}, network off.` +
          (parsed.restore ? " Network enabled for npm ci only." : ""),
      }
    );
  },
);

const isUnusedOutputDir = (root: string, buildDir: string) =>
  Effect.tryPromise({
    try: async () => {
      let current = root;
      for (const segment of NodePath.relative(root, buildDir).split(NodePath.sep)) {
        current = NodePath.join(current, segment);
        const stat = await NodeFS.promises.lstat(current).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code !== "ENOENT") throw cause;
          return null;
        });
        if (!stat) return true;
        if (!stat.isDirectory()) return false;
      }
      return false;
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => false));

// Builds the preset in a throwaway checkout of revision and discards the output.
export const runPresetBuildAtRevision = Effect.fn("VerifierRunnerFactory.runPresetBuildAtRevision")(
  function* (
    repoPath: string,
    revision: string,
    buildCommand: string,
    outputDir: string,
    inspect?: (dir: string) => Effect.Effect<void>,
    sourceKind: "head" | "base" = "head",
  ) {
    const snapshot = yield* snapshotCandidate(repoPath, revision, undefined, sourceKind).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!snapshot)
      return blockedStep("Could not check out the pinned candidate commit for verification.");
    const output = webOutputDir(buildCommand, outputDir.trim() || "dist");
    const buildDir = NodePath.resolve(snapshot, output);
    if (buildDir === snapshot || !buildDir.startsWith(`${snapshot}${NodePath.sep}`))
      return blockedStep(
        `Candidate build output directory "${output}" escapes candidate workspace root.`,
      );
    if (!(yield* isUnusedOutputDir(snapshot, buildDir)))
      return blockedStep(
        "A clean build requires an unused output directory. Remove tracked output or links from the commit, or select a new directory.",
      );
    const build = yield* runValidatedPresetBuild(snapshot, buildCommand, buildDir, repoPath);
    if (build.status !== "passed") return build;
    if (
      inspect &&
      (yield* Effect.promise(() => NodeFS.promises.realpath(buildDir).catch(() => null))) ===
        buildDir
    )
      yield* inspect(buildDir);
    return { status: "passed" as const };
  },
  Effect.scoped,
);

const MOBILE_BUILD_TIMEOUT_MS = 30 * 60_000;
const MOBILE_RESTORE_TIMEOUT_MS = 10 * 60_000;
// One locked install per package manager, from the lockfile committed at the head, with install
// scripts off. Afterwards only the scripts the repository allows run (see buildMobileAtHead).
const MOBILE_RESTORES: ReadonlyArray<{
  readonly lockfile: string;
  readonly unless?: string;
  readonly binary: string;
  readonly args: ReadonlyArray<string>;
}> = [
  {
    lockfile: "package-lock.json",
    binary: "npm",
    args: ["ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  },
  {
    lockfile: "pnpm-lock.yaml",
    binary: "pnpm",
    args: ["install", "--frozen-lockfile", "--ignore-scripts"],
  },
  {
    lockfile: "yarn.lock",
    unless: ".yarnrc.yml",
    binary: "yarn",
    args: ["install", "--frozen-lockfile", "--ignore-scripts", "--non-interactive"],
  },
  { lockfile: "yarn.lock", binary: "yarn", args: ["install", "--immutable", "--mode=skip-build"] },
  {
    lockfile: "bun.lock",
    binary: "bun",
    args: ["install", "--frozen-lockfile", "--ignore-scripts"],
  },
  {
    lockfile: "bun.lockb",
    binary: "bun",
    args: ["install", "--frozen-lockfile", "--ignore-scripts"],
  },
];
// Toolchain locations the build needs; the server's own environment supplies them.
const MOBILE_TOOLCHAIN_VARIABLES = ["JAVA_HOME", "DEVELOPER_DIR"];

// The build's HOME is a throwaway folder, so the Android SDK is found from the server user's own.
const mobileToolchainEnv = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const sdk = androidSdkFolder(env, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
  return {
    ...Object.fromEntries(
      MOBILE_TOOLCHAIN_VARIABLES.flatMap((name) => (env[name] ? [[name, env[name]]] : [])),
    ),
    ...(sdk
      ? { ANDROID_HOME: env.ANDROID_HOME || sdk, ANDROID_SDK_ROOT: env.ANDROID_SDK_ROOT || sdk }
      : {}),
    // CocoaPods stops with "Unicode Normalization not appropriate for ASCII-8BIT" without it.
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  } satisfies NodeJS.ProcessEnv;
});

// Gradle and Kotlin daemons leave the build's process group and serve later builds.
const MOBILE_GRADLE_PROPERTIES =
  "org.gradle.daemon=false\nkotlin.compiler.execution.strategy=in-process\n";

const mobileToolCacheEnv = (dir: string, nodePinned: boolean) =>
  Effect.tryPromise({
    try: async () => {
      const gradle = NodePath.join(dir, "gradle");

      await NodeFS.promises.mkdir(dir, { mode: 0o700 });
      await NodeFS.promises.mkdir(gradle);
      await NodeFS.promises.writeFile(
        NodePath.join(gradle, "gradle.properties"),
        MOBILE_GRADLE_PROPERTIES,
        { flag: "wx" },
      );
      const vite = NodePath.join(dir, "vite-plus");
      await NodeFS.promises.mkdir(vite);
      await setViteNodeMode(vite, nodePinned);
      return {
        GRADLE_USER_HOME: gradle,
        CP_HOME_DIR: NodePath.join(dir, "cocoapods"),
        CP_CACHE_DIR: NodePath.join(dir, "cocoapods-cache"),
        npm_config_cache: NodePath.join(dir, "npm"),
        VP_HOME: vite,
      } satisfies NodeJS.ProcessEnv;
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

export interface MobileBuildRefusal {
  readonly cause: BlockedCause;
  readonly detail: string;
  /** The scrubbed log of every step that ran, when any did. */
  readonly log?: string;
}

const gitOutput = (cwd: string, args: ReadonlyArray<string>, original = cwd) =>
  Effect.tryPromise({
    try: () =>
      NodeUtil.promisify(NodeChildProcess.execFile)(
        resolveGit([cwd, original]),
        ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
        { cwd, env: gitEnvironment, timeout: 30_000, encoding: "utf8" },
      ).then(({ stdout }) => stdout),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

const MOBILE_OUTPUT_DRAIN_MS = 2_000;

type MobileBuildLog = ReturnType<typeof makeBuildLog>;

interface MobileBuildStep {
  readonly original: string;
  readonly cache: string;
  readonly isolation: string[];
  readonly registryFile?: string;
  readonly checkout: string;
  readonly install?: boolean;
  readonly step: "restore" | "pods" | "build";
  /** The build's own throwaway HOME. */
  readonly home: string;
  /** Toolchain, locale and tool-cache variables added to the scrubbed environment. */
  readonly env: NodeJS.ProcessEnv;
  /** The whole build's log, shared by its steps. */
  readonly log: MobileBuildLog;
  /** Values handed to the build that must never be shown, such as a registry token. */
  readonly secrets: ReadonlyArray<string>;
}

interface MobileStepFailure {
  readonly cause: BlockedCause;
  readonly detail: string;
}

const runMobileBuildCommand = Effect.fn("VerifierRunnerFactory.runMobileBuildCommand")(function* (
  cwd: string,
  binary: string,
  args: ReadonlyArray<string>,
  {
    step,
    home,
    env: added,
    log,
    secrets,
    checkout,
    original,
    registryFile,
    cache,
    isolation,
    install = false,
  }: MobileBuildStep,
) {
  const serverEnv = yield* HostProcess.Environment;
  const serverHome = yield* HostProcess.HomeDirectory;
  const name =
    step === "restore" ? "dependency restore" : step === "pods" ? "pod install" : "build";
  // This step's own output says why it failed. It is scrubbed before anyone sees it.
  const own = makeBuildLog(4 * 1024 * 1024);
  log.push(Buffer.from(`\n$ ${[binary, ...args].join(" ")}\n`));
  const withOutput = (failure: string, cause: BlockedCause): MobileStepFailure => {
    const options = { env: serverEnv, home: serverHome, secrets };
    const text = scrubBuildText(own.text(), options);
    const highlights = buildFailureHighlights(text);
    // The key lines come first; the end of the output follows, shorter when there are key lines.
    const tail = scrubBuildOutput(text, options, highlights.length > 0 ? 20 : 200);
    if (highlights.length === 0 && !tail)
      return { cause, detail: `${failure} It wrote no output.` };
    return {
      cause,
      detail: [
        failure,
        ...(highlights.length > 0
          ? [`What went wrong (secrets removed):\n${highlights.join("\n")}`]
          : []),
        ...(tail ? [`Last lines of its output (secrets removed):\n${tail}`] : []),
        "The full build log is attached to this verdict.",
      ].join("\n"),
    };
  };
  const limitMs = step === "restore" ? MOBILE_RESTORE_TIMEOUT_MS : MOBILE_BUILD_TIMEOUT_MS;
  return yield* Effect.callback<MobileStepFailure | null>((resume) => {
    // Installers write shell profiles and config under these, never the server user's own.
    const env: NodeJS.ProcessEnv = {
      ...buildWebBuildEnv(home),
      ZDOTDIR: home,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
      XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
      XDG_CACHE_HOME: NodePath.join(home, ".cache"),
      NODE_ENV: undefined,
      ...added,
    };
    // The head's build runs in its own process group, which ends with it: nothing it starts may
    // stay behind to answer for the device, or hold its output open.
    const native = ["pod", "gradle", "./gradlew", "xcodebuild"].includes(binary);
    const network = install || native;
    const command = isolatedCommand({
      checkout,
      original,
      cwd,
      binary,
      args,
      env,
      install: network,
      native,
      ...(registryFile ? {} : { cache }),
      ...(registryFile ? { registryFile } : {}),
    });
    if ("problem" in command) {
      resume(Effect.succeed({ cause: "other", detail: command.problem }));
      return;
    }
    // Xcode loads CoreSimulator and uses host services outside the candidate sandbox.
    const hostXcode = binary === "xcodebuild" && isolationName === "sandbox-exec" && !registryFile;
    const boundary = `${binary}: ${hostXcode ? "not isolated" : isolationName}, ${network ? "network on" : "network off"}`;
    isolation.push(boundary);
    log.push(Buffer.from(`[${boundary}. Device control runs outside this sandbox.]\n`));
    const child = NodeChildProcess.spawn(
      hostXcode ? "/usr/bin/xcodebuild" : command.file,
      hostXcode ? args : command.args,
      {
        cwd,
        env: command.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    );
    const problem = hostXcode ? () => null : launchStatus(child, binary);
    let settled = false;
    const settle = (result: Effect.Effect<MobileStepFailure | null>) => {
      if (settled) return;
      settled = true;
      killCandidate(child);
      resume(result);
    };
    let closed = false;
    let onClosed: (() => void) | undefined;
    child.once("close", () => {
      closed = true;
      onClosed?.();
    });
    let written = 0;
    const keep = (chunk: Buffer) => {
      own.push(chunk);
      log.push(chunk);
      written += chunk.length;
      if (written > BUILD_OUTPUT_STOP_BYTES)
        settle(
          Effect.succeed(
            withOutput(
              `The ${name} was stopped: it wrote more than ${BUILD_OUTPUT_STOP_BYTES / 1024 / 1024} MiB of output.`,
              "build_failed",
            ),
          ),
        );
    };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    child.once("error", () =>
      settle(
        Effect.succeed({
          cause: "other",
          detail: hostXcode
            ? "Xcode could not start. Check the Xcode installation."
            : isolationProblem,
        }),
      ),
    );
    child.once("exit", (code, signal) => {
      const exit = code ?? signal ?? "unknown";
      log.push(Buffer.from(`[exit ${exit}]\n`));
      const failure =
        code === 0
          ? null
          : step === "restore"
            ? `The dependency restore failed (exit ${exit}), so nothing was built. Check that the committed lockfile matches package.json and that the worker can reach the registry.`
            : step === "pods"
              ? `pod install failed (exit ${exit}), so nothing was built.`
              : `The build failed (exit ${exit}), so nothing was verified. Reproduce it in a clean checkout of the head.`;
      // Output still in the pipes arrives before "close"; the timeout covers a process that
      // left the group still holding them.
      const drained = Effect.callback<void>((done) => {
        if (closed) done(Effect.void);
        else onClosed = () => done(Effect.void);
      });
      settle(
        drained.pipe(
          Effect.timeoutOption(MOBILE_OUTPUT_DRAIN_MS),
          Effect.map(() => {
            const detail = problem();
            if (detail) return { cause: "other" as const, detail };
            return failure === null
              ? null
              : withOutput(failure, buildFailureCause(step, own.text()));
          }),
        ),
      );
    });
    return Effect.sync(() => {
      settled = true;
      killCandidate(child);
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: limitMs,
      orElse: () =>
        Effect.sync(() => {
          log.push(Buffer.from(`[stopped after ${limitMs / 60_000} minutes]\n`));
          return withOutput(
            `The ${name} did not finish within ${limitMs / 60_000} minutes.`,
            "timeout",
          );
        }),
    }),
  );
});

const BUILD_FILE =
  /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc\.yml|bun\.lockb?|\.npmrc|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties|gradle-wrapper\.properties|gradlew|Podfile(?:\.lock)?|app\.json|app\.config\.[cm]?[jt]s|eas\.json|metro\.config\.[cm]?js|babel\.config\.[cm]?js|project\.pbxproj|contents\.xcworkspacedata|patches\/[^/]+\.patch)$/;
const MAX_RECORDED_BUILD_FILES = 200;

// The head's blob of every file the build command names and of the project's build files.
const buildRecipeAt = Effect.fn("VerifierRunnerFactory.buildRecipeAt")(function* (
  snapshot: string,
  original: string,
  head: string,
  command: string,
  argv: ReadonlyArray<string>,
) {
  const named = new Set(
    argv.flatMap((part) => {
      const path = NodePath.posix.normalize(part);
      return path.startsWith("../") || NodePath.posix.isAbsolute(path) ? [] : [path];
    }),
  );
  const tree = (yield* gitOutput(snapshot, ["ls-tree", "-r", "--full-tree", head], original)) ?? "";
  const files = tree.split("\n").flatMap((line) => {
    const [, type, blob, path] = /^\d+ (\w+) ([0-9a-f]+)\t(.+)$/.exec(line) ?? [];
    return type === "blob" && path && blob && (named.has(path) || BUILD_FILE.test(path))
      ? [{ path, blob }]
      : [];
  });
  files.sort((a, b) => Number(named.has(b.path)) - Number(named.has(a.path)));
  return {
    command,
    files: files.slice(0, MAX_RECORDED_BUILD_FILES),
    ...(files.length > MAX_RECORDED_BUILD_FILES ? { truncated: true } : {}),
  } satisfies MobileBuildRecipe;
});

// The one process listening on the port on this host, or null when none or several do.
const wdaListenerPid = (port: number) =>
  Effect.promise(() =>
    NodeUtil.promisify(NodeChildProcess.execFile)(LSOF_BIN, lsofListenerArgs(port), {
      timeout: 10_000,
      encoding: "utf8",
    }).then(
      ({ stdout }) => singleListenerPid(stdout),
      () => null,
    ),
  );

/**
 * Builds the preset at exactly the verified head, in a fresh checkout of committed files, and
 * returns the artifact it made. Nothing already in a working tree is ever used.
 */
export const buildMobileAtHead = Effect.fn("VerifierRunnerFactory.buildMobileAtHead")(function* (
  runInput: VerifierRunInput,
  platform: "android" | "ios",
  presetArtifactPath: string | undefined,
  toolCacheDir?: string,
  {
    registryToken,
    reuse,
    gradleStore,
  }: {
    readonly registryToken?: string | undefined;
    readonly reuse?: MobileBuildReuse;
    readonly gradleStore?: ReturnType<typeof makeGradleStore> | undefined;
  } = {},
) {
  const head = runInput.headRevision;
  const preset = runInput.preset;
  const refuse = (detail: string, cause: BlockedCause = "other"): MobileBuildRefusal => ({
    cause,
    detail,
  });
  if (preset.platform !== platform)
    return refuse(`The build did not run: the preset is for ${preset.platform}, not ${platform}.`);
  const status = yield* gitOutput(runInput.repoPath, ["status", "--porcelain"]);
  if (status === null) return refuse("The build did not run: the checkout could not be read.");
  if (status.trim() !== "")
    return refuse(
      `The build did not run: the checkout has uncommitted changes, so a build cannot be tied to head ${head.slice(0, 12)}. Commit or discard them and verify again.`,
    );
  if ((yield* gitOutput(runInput.repoPath, ["rev-parse", "HEAD"]))?.trim() !== head)
    return refuse(
      `The build did not run: the checkout is not at the head being verified (${head.slice(0, 12)}).`,
      "head_mismatch",
    );
  const recipeConfig = preset.buildRecipe;
  if ((recipeConfig === undefined) === (preset.buildCommand === undefined))
    return refuse(
      "The build did not run: the preset must set either buildCommand or buildRecipe, and not both.",
    );
  const parsed = preset.buildCommand ? parseMobileBuildCommand(preset.buildCommand) : undefined;
  if (parsed && "refusal" in parsed) return refuse(`The build did not run: ${parsed.refusal}`);
  const commandSteps = parsed?.steps ?? [];
  const configuration = recipeConfig?.configuration ?? "Release";
  const buildEnv = preset.buildEnv ?? {};
  const reserved = reservedBuildEnvNames(buildEnv);
  if (reserved.length > 0)
    return refuse(
      `The build did not run: buildEnv sets ${reserved.join(", ")}, which the verifier sets itself. Use other names, such as a flavor variable your build reads.`,
    );
  if (presetArtifactPath !== undefined && NodePath.isAbsolute(presetArtifactPath))
    return refuse(
      "The build did not run: the build output path must be relative to the project, so the verifier reads its own build and not a file outside it.",
    );
  // The recipe runs in the app's own folder: the one above the platform folder in the build path.
  const segments = presetArtifactPath?.split("/") ?? [];
  const appDir =
    recipeConfig && segments.indexOf(platform) > 0
      ? segments.slice(0, segments.indexOf(platform)).join("/")
      : ".";
  const inApp = (path: string) => (appDir === "." ? path : `${appDir}/${path}`);
  let artifactPath =
    presetArtifactPath ??
    (recipeConfig
      ? platform === "android"
        ? expoRecipeCommands.apkPath(configuration)
        : undefined
      : platform === "android"
        ? "android/app/build/outputs/apk/release/app-release.apk"
        : `${(preset.platform === "ios" && preset.derivedDataDir) || "ios/build"}/Build/Products/Release-iphonesimulator/App.app`);
  const snapshot = yield* snapshotCandidate(runInput.repoPath, head).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (!snapshot)
    return refuse("The build did not run: the head being verified could not be checked out.");
  const attributes = yield* Effect.promise(() =>
    NodeFS.promises.readFile(NodePath.join(snapshot, ".gitattributes"), "utf8").catch(() => ""),
  );
  if (/filter=lfs/.test(attributes))
    return refuse(
      "The build did not run: this repository stores files in Git LFS, which the verifier's checkout does not fetch.",
    );
  const outputOf = (path: string) => {
    const resolved = NodePath.resolve(snapshot, path);
    return resolved.startsWith(`${snapshot}${NodePath.sep}`) ? resolved : null;
  };
  const checkOutput = Effect.fn("VerifierRunnerFactory.checkOutput")(function* (path: string) {
    const resolved = outputOf(path);
    if (!resolved) return "The build did not run: the build output path leaves the project.";
    if (!(yield* isUnusedOutputDir(snapshot, resolved)))
      return `The build did not run: ${path} is committed, so a build cannot be told apart from it. Remove it from the repository.`;
    return null;
  });
  if (artifactPath !== undefined) {
    const unusable = yield* checkOutput(artifactPath);
    if (unusable) return refuse(unusable);
  }
  // A build step may run only the head's own files, so nothing made elsewhere stands in for a build.
  for (const argv of commandSteps) {
    const outside = fileOutsideCheckout(argv, snapshot, snapshot);
    if (outside !== undefined)
      return refuse(
        `The build did not run: "${argv.join(" ")}" runs ${outside}, a file outside the head's checkout. A build may run only files committed at the head; commit the script and name it by a path inside the repository.`,
        "build_mismatch",
      );
  }
  const exists = (path: string) =>
    Effect.promise(() =>
      NodeFS.promises.lstat(path).then(
        () => true,
        () => false,
      ),
    );
  const toolchain = yield* mobileToolchainEnv;
  const usesGradle =
    recipeConfig !== undefined ||
    commandSteps.some(([binary]) => binary === "./gradlew" || binary === "gradle");
  if (
    platform === "android" &&
    usesGradle &&
    !toolchain.ANDROID_HOME &&
    !(yield* exists(NodePath.join(snapshot, inApp("android/local.properties"))))
  )
    return refuse(
      "The build did not run: the Android SDK location is not set. Set ANDROID_HOME on the verification worker, install the SDK in its standard folder (~/Library/Android/sdk on macOS, ~/Android/Sdk on Linux), or commit android/local.properties.",
    );
  const home = NodePath.join(NodePath.dirname(snapshot), "home");
  const cacheDir = NodePath.join(NodePath.dirname(snapshot), "tools");
  const isolation: string[] = [];
  const nodePinned = yield* Effect.promise(() =>
    pinsNodeVersion([...new Set([snapshot, NodePath.join(snapshot, appDir)])]),
  );
  const toolCache = yield* mobileToolCacheEnv(cacheDir, nodePinned);
  if (!toolCache)
    return refuse(
      `The build did not run: the verifier's build tool cache ${cacheDir} could not be prepared. Check that the server can write to it.`,
    );
  const log = makeBuildLog();
  log.push(
    Buffer.from(
      nodePinned
        ? "[Node: the version the app pins.]\n"
        : "[Node: the machine's own, as outside the verifier, since the app pins no version.]\n",
    ),
  );
  const secrets: Array<string> = registryToken ? [registryToken] : [];
  if (!(yield* Effect.promise(() => isolationAvailable(runInput.repoPath))))
    return refuse(isolationProblem);
  const buildStep = {
    original: runInput.repoPath,
    cache: cacheDir,
    isolation,
    checkout: snapshot,
    home,
    env: { ...toolchain, ...toolCache, ...buildEnv },
    log,
    secrets,
  };
  const serverEnv = yield* HostProcess.Environment;
  const serverHome = yield* HostProcess.HomeDirectory;
  const hostArch = yield* HostProcess.Architecture;
  const scrubbedLog = () =>
    scrubBuildText(log.text(), { env: serverEnv, home: serverHome, secrets });
  // Every refusal after the first step ran carries the whole log so far.
  const failed = (failure: MobileStepFailure | string, cause: BlockedCause = "other") =>
    typeof failure === "string"
      ? { cause, detail: failure, log: scrubbedLog() }
      : { ...failure, log: scrubbedLog() };
  const isFile = (name: string) =>
    Effect.promise(() =>
      NodeFS.promises.lstat(NodePath.join(snapshot, name)).then(
        (stat) => stat.isFile(),
        () => false,
      ),
    );
  const readText = (name: string) =>
    Effect.promise(() =>
      NodeFS.promises.readFile(NodePath.join(snapshot, name), "utf8").catch(() => undefined),
    );
  let recipe: MobileBuildRecipe = yield* buildRecipeAt(
    snapshot,
    runInput.repoPath,
    head,
    preset.buildCommand ?? `expo recipe (${configuration})`,
    commandSteps.flat(),
  );
  if (Object.keys(buildEnv).length > 0) recipe = { ...recipe, buildEnv };
  const wdaPort = preset.platform === "ios" ? preset.wdaPort : undefined;
  // The screen is read from the WebDriverAgent that was already running, never one the build ran.
  const wdaListener = wdaPort === undefined ? undefined : yield* wdaListenerPid(wdaPort);
  if (wdaListener === null)
    return refuse(
      `The build did not run: no one process listens on WebDriverAgent's port ${wdaPort}. Start WebDriverAgent before verification, so the screen cannot come from something the build started.`,
    );
  // A build kept from an earlier run of this head and these settings stands in for a new one.
  const keptAt =
    reuse && toolCacheDir
      ? yield* Effect.tryPromise({
          try: async () => {
            const key = mobileProjectKey(runInput.projectId);
            await NodeFS.promises.mkdir(toolCacheDir, { recursive: true, mode: 0o700 });
            const root = await NodeFS.promises.realpath(toolCacheDir);
            const project = NodePath.join(root, key);
            await ensureCandidateDirectory(root, project);
            return NodePath.join(project, "builds", platform);
          },
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const reuseKey = keptAt
    ? mobileBuildReuseKey({
        head,
        platform,
        buildCommand: preset.buildCommand,
        buildRecipe: preset.buildRecipe,
        buildEnv,
        artifactPath: presetArtifactPath,
        derivedDataDir: preset.platform === "ios" ? preset.derivedDataDir : undefined,
        privateRegistry: preset.privateRegistry,
      })
    : undefined;
  const kept = keptAt ? reuse?.get(keptAt) : undefined;
  let reused: ReusableBuild | undefined;
  if (keptAt && kept && kept.key === reuseKey && !(yield* checkOutput(kept.artifactPath))) {
    const target = outputOf(kept.artifactPath);
    if (
      target &&
      (yield* Effect.promise(() => restoreReusableBuild(keptAt, target, kept.digest, snapshot)))
    )
      reused = kept;
    else reuse?.delete(keptAt);
  }
  if (reused) {
    artifactPath = reused.artifactPath;
    recipe = {
      ...reused.recipe,
      reusedBuild: { key: reused.key.slice(0, 16), builtAtMs: reused.builtAtMs },
    };
    log.push(Buffer.from(reusedBuildLog(reused)));
  } else {
    if (gradleStore) yield* Effect.promise(() => gradleStore.seed(toolCache.GRADLE_USER_HOME));
    let registryConfig: string | undefined;
    if (preset.privateRegistry) {
      if (!registryToken)
        return refuse(
          `The build did not run: the preset reads packages from ${redactUrl(preset.privateRegistry.url) ?? DROPPED_URL}, but no ${REGISTRY_TOKEN_SECRET} secret is bound to the verifier. Bind the registry token as ${REGISTRY_TOKEN_SECRET} in the verifier's settings.`,
          "registry_auth",
        );
      const npmrc = privateRegistryNpmrc(
        preset.privateRegistry.url,
        preset.privateRegistry.scope,
        registryToken,
      );
      if (!npmrc)
        return refuse(
          `The build did not run: the private registry ${redactUrl(preset.privateRegistry.url) ?? DROPPED_URL} is not an https URL. Plain http is allowed only for a registry on this machine, because anyone on the network path could read the token.`,
          "registry_auth",
        );
      registryConfig = npmrc;
    }
    // Dependencies are restored at the clone root and at the app's own package in a monorepo: the
    // nearest folder holding package.json at or above the build output.
    let restoreDir =
      appDir !== "." ? appDir : artifactPath ? NodePath.posix.dirname(artifactPath) : ".";
    while (restoreDir !== "." && !(yield* isFile(`${restoreDir}/package.json`)))
      restoreDir = NodePath.posix.dirname(restoreDir);
    const restores: Array<string> = [];
    // `local` flags name this worker's paths, so the recipe leaves them out.
    const restore = (
      dir: string,
      binary: string,
      args: ReadonlyArray<string>,
      local: ReadonlyArray<string> = [],
      env: NodeJS.ProcessEnv = {},
    ) => {
      restores.push(`${dir}: ${[binary, ...args].join(" ")}`);
      return runMobileBuildCommand(NodePath.join(snapshot, dir), binary, [...args, ...local], {
        ...buildStep,
        ...(env.HOME ? { home: env.HOME } : {}),
        env: env.HOME ? { ...env } : { ...buildStep.env, ...env },
        step: "restore",
        ...(env.npm_config_userconfig ? { registryFile: env.npm_config_userconfig } : {}),
        install: args[0] === "ci" || args[0] === "install",
      });
    };
    // The registry's npmrc exists only while a locked install runs with scripts off, in a new
    // private folder outside the build's home, and is gone on every way out of the install. Every
    // folder is installed before any repository code runs, so no process it starts can be alive
    // while the token is readable.
    const withRegistry = <A, E, R>(install: (env: NodeJS.ProcessEnv) => Effect.Effect<A, E, R>) => {
      const config = registryConfig;
      return config === undefined
        ? install({})
        : Effect.acquireUseRelease(
            Effect.promise(async () => {
              const dir = await NodeFS.promises.mkdtemp(
                NodePath.join(NodePath.dirname(snapshot), "registry-"),
              );
              const file = NodePath.join(dir, "npmrc");
              await NodeFS.promises.writeFile(file, config, { mode: 0o600, flag: "wx" });
              await NodeFS.promises.mkdir(NodePath.join(dir, "home"));
              return NodeFS.promises.realpath(dir);
            }),
            (dir) =>
              install({
                HOME: NodePath.join(dir, "home"),
                COREPACK_ENV_FILE: "0",
                COREPACK_ENABLE_AUTO_PIN: "0",
                COREPACK_ENABLE_PROJECT_SPEC: "0",
                GIT_TERMINAL_PROMPT: "0",
                GIT_ALLOW_PROTOCOL: "https:ssh:git",
                ...REGISTRY_INSTALL_ENV,
                npm_config_userconfig: NodePath.join(dir, "npmrc"),
                pnpm_config_userconfig: NodePath.join(dir, "npmrc"),
              }),
            (dir) =>
              Effect.promise(() => NodeFS.promises.rm(dir, { recursive: true, force: true })),
          );
    };
    const installed: Array<{
      readonly dir: string;
      readonly binary: string;
      readonly manifest: { readonly scripts?: Readonly<Record<string, unknown>> };
    }> = [];
    for (const dir of restoreDir === "." ? ["."] : [".", restoreDir]) {
      const manifestPath = dir === "." ? "package.json" : `${dir}/package.json`;
      if (!(yield* isFile(manifestPath))) continue;
      const manifest = yield* readText(manifestPath).pipe(
        Effect.map((text) => {
          try {
            return JSON.parse(text ?? "") as {
              readonly packageManager?: unknown;
              readonly pnpm?: unknown;
              readonly scripts?: Readonly<Record<string, unknown>>;
            };
          } catch {
            return {};
          }
        }),
      );
      const declared = manifest.packageManager;
      const manager = typeof declared === "string" ? declared.split("@")[0] : undefined;
      let locked: (typeof MOBILE_RESTORES)[number] | undefined;
      let anyLockfile = false;
      for (const candidate of MOBILE_RESTORES) {
        if (!(yield* isFile(NodePath.posix.join(dir, candidate.lockfile)))) continue;
        anyLockfile = true;
        if (
          !locked &&
          (manager === undefined || candidate.binary === manager) &&
          !(
            candidate.unless !== undefined &&
            (yield* isFile(NodePath.posix.join(dir, candidate.unless)))
          )
        )
          locked = candidate;
      }
      if (!locked) {
        // A workspace root's lockfile covers a package without one of its own.
        if (!anyLockfile && restores.length > 0) continue;
        return failed(
          manager !== undefined && anyLockfile
            ? `The build did not run: ${manifestPath} names ${manager} as its package manager, but the lockfile committed beside it is another package manager's, so its dependencies cannot be restored as the head pins them.`
            : `The build did not run: ${manifestPath} has no committed lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock or bun.lock), so its dependencies cannot be restored as the head pins them.`,
        );
      }
      const pnpm = locked.binary === "pnpm";
      // pnpm's store lives in the tool cache. Packages are cloned or copied out of it, never
      // hard-linked, so a postinstall that patches node_modules cannot change the store.
      // Yarn reads a registry token from .yarnrc.yml and may run the repository's own Yarn release;
      // Bun ignores the environment settings that keep the token's requests on the registry.
      if (registryConfig !== undefined && (locked.binary === "yarn" || locked.binary === "bun"))
        return failed(
          `The build did not run: privateRegistry works with npm and pnpm, but ${manifestPath} uses ${locked.binary === "yarn" ? "Yarn" : "Bun"}. Remove privateRegistry from the preset, or restore with npm or pnpm.`,
          "registry_auth",
        );
      if (registryConfig !== undefined && preset.privateRegistry) {
        // npm and pnpm also read a workspace root's files above the package, wherever it is.
        const folders = [dir];
        while (folders.at(-1) !== ".") folders.push(NodePath.posix.dirname(folders.at(-1) ?? "."));
        const read = (folder: string, name: string) => readText(NodePath.posix.join(folder, name));
        const npmrcs: Array<string> = [];
        const pnpmSettings: Array<unknown> = [manifest.pnpm];
        const lockfiles: Array<unknown> = [];
        for (const folder of folders) {
          for (const name of [".corepack.env", ".pnpmfile.cjs", ".pnpmfile.mjs"]) {
            if (yield* exists(NodePath.join(snapshot, folder, name)))
              return failed(
                `Private install blocked. Remove ${name} or disable privateRegistry so repository tools cannot read the token.`,
              );
          }
          for (const name of [
            ".npmrc",
            "package.json",
            "pnpm-workspace.yaml",
            "pnpm-lock.yaml",
            "package-lock.json",
            "npm-shrinkwrap.json",
          ]) {
            const path = NodePath.join(snapshot, folder, name);
            if (
              (yield* exists(path)) &&
              !(yield* Effect.promise(
                async () =>
                  (await NodeFS.promises.realpath(path).catch(() => null)) === path &&
                  (await NodeFS.promises.lstat(path)).isFile(),
              ))
            )
              return failed(
                `Private install blocked. ${name} must be a regular file in the checkout.`,
              );
          }
          const npmrc = yield* read(folder, ".npmrc");
          if (npmrc === undefined && (yield* exists(NodePath.join(snapshot, folder, ".npmrc"))))
            return failed("Private install blocked. Could not check .npmrc.");
          if (npmrc !== undefined) npmrcs.push(npmrc);
          if (pnpm) {
            pnpmSettings.push(parsePackageFile(yield* read(folder, "pnpm-workspace.yaml"), "yaml"));
            lockfiles.push(parsePackageFile(yield* read(folder, "pnpm-lock.yaml"), "yaml"));
          } else
            for (const name of ["package-lock.json", "npm-shrinkwrap.json"])
              lockfiles.push(parsePackageFile(yield* read(folder, name), "json"));
        }
        const exposure = registryTokenExposure(
          { npmrc: npmrcs.join("\n"), pnpmSettings, lockfiles },
          preset.privateRegistry.url,
        );
        // A policy refusal of the repository's own setting: the token itself is not at fault.
        if (exposure)
          return failed(
            `The build did not run: with privateRegistry, the repository may not change where or how the registry token is sent, but its ${exposure}.${exposure.includes("let the preset supply the token") ? "" : " Remove that setting, or remove privateRegistry from the preset."}`,
          );
      }
      const installFailure = yield* withRegistry((env) =>
        restore(
          dir,
          locked.binary,
          locked.args,
          pnpm
            ? [
                "--store-dir",
                NodePath.join(env.HOME ?? cacheDir, "pnpm-store"),
                "--package-import-method",
                "clone-or-copy",
                // A pnpmfile is repository code, and would run while the token is readable.
                ...(registryConfig === undefined ? [] : ["--ignore-pnpmfile"]),
              ]
            : registryConfig !== undefined
              ? ["--no-git"]
              : [],
          env,
        ),
      );
      if (installFailure) return failed(installFailure);
      installed.push({ dir, binary: locked.binary, manifest });
    }
    // Install scripts the repository allows by name, then its own postinstall; nothing else.
    for (const { dir, binary, manifest } of installed) {
      if (binary === "pnpm") {
        const workspace =
          (yield* readText(NodePath.posix.join(dir, "pnpm-workspace.yaml"))) ??
          (yield* readText("pnpm-workspace.yaml"));
        const allowed = pnpmAllowedBuilds(manifest, parsePnpmWorkspace(workspace));
        if (allowed.length > 0) {
          const rebuildFailure = yield* restore(dir, "pnpm", ["rebuild", ...allowed]);
          if (rebuildFailure) return failed(rebuildFailure);
        }
      }
      if (typeof manifest.scripts?.postinstall === "string") {
        const postinstallFailure = yield* restore(dir, binary, ["run", "postinstall"]);
        if (postinstallFailure) return failed(postinstallFailure);
      }
    }
    if (restores.length > 0) {
      recipe = { ...recipe, restore: restores };
      const artifact = artifactPath ? outputOf(artifactPath) : null;
      if (artifact && !(yield* isUnusedOutputDir(snapshot, artifact)))
        return failed(
          "Dependency restore populated the build output. Choose an unused output directory and rebuild.",
        );
    }
    const steps: Array<string> = [];
    const runStep = (dir: string, argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) => {
      steps.push(`${dir}: ${argv.join(" ")}`);
      return runMobileBuildCommand(NodePath.join(snapshot, dir), argv[0] ?? "", argv.slice(1), {
        ...buildStep,
        env: { ...buildStep.env, ...env },
        step: argv[0] === "pod" ? "pods" : "build",
      });
    };
    if (recipeConfig) {
      const native = inApp(platform);
      // A committed native folder is the app's own; only a generated one is made by prebuild.
      if (!(yield* exists(NodePath.join(snapshot, native)))) {
        const prebuildFailure = yield* runStep(appDir, expoRecipeCommands.prebuild(platform));
        if (prebuildFailure) return failed(prebuildFailure);
      }
      if (platform === "ios") {
        const podsFailure = yield* runStep(native, expoRecipeCommands.pods());
        if (podsFailure) return failed(podsFailure);
        const workspaces = yield* Effect.promise(() =>
          NodeFS.promises
            .readdir(NodePath.join(snapshot, native))
            .then((names) => names.filter((name) => name.endsWith(".xcworkspace")))
            .catch(() => []),
        );
        const workspace = workspaces.length === 1 ? workspaces[0] : undefined;
        if (!workspace)
          return failed(
            `The build did not run: the Expo recipe needs exactly one .xcworkspace in ${native}, and found ${workspaces.length}.`,
            "build_failed",
          );
        const scheme = workspace.slice(0, -".xcworkspace".length);
        artifactPath ??= inApp(expoRecipeCommands.appPath(scheme, configuration));
        const unusable = yield* checkOutput(artifactPath);
        if (unusable) return failed(unusable);
        if (configuration === "Debug") {
          const dir = NodePath.join(snapshot, native);
          const safe = yield* Effect.promise(() => configureIosDebugBundle(dir));
          if (!safe) return failed("Could not safely configure the debug build in its checkout.");
        }
        const buildFailure = yield* runStep(
          native,
          expoRecipeCommands.xcodebuild({
            workspace,
            scheme,
            configuration,
            arch: hostSimulatorArch(hostArch),
            packageCache: NodePath.join(cacheDir, "swiftpm"),
          }),
          configuration === "Debug" ? { RCT_NO_LAUNCH_PACKAGER: "1" } : {},
        );
        if (buildFailure) return failed(buildFailure);
      } else {
        const debugInitScript =
          configuration === "Debug"
            ? NodePath.join(home, "anduril-debug-bundle.gradle")
            : undefined;
        if (debugInitScript)
          yield* Effect.promise(() =>
            NodeFS.promises.writeFile(debugInitScript, ANDROID_DEBUG_BUNDLE_INIT_SCRIPT, {
              flag: "wx",
            }),
          );
        const buildFailure = yield* runStep(
          native,
          expoRecipeCommands.gradle(configuration, hostAndroidAbi(hostArch), debugInitScript),
        );
        if (buildFailure) return failed(buildFailure);
      }
    } else {
      for (const argv of commandSteps) {
        const stepFailure = yield* runStep(".", argv);
        if (stepFailure) return failed(stepFailure);
      }
    }
    recipe = { ...recipe, steps, isolation };
  }
  if (artifactPath === undefined)
    return failed("The build finished but its output path is unknown.", "build_failed");
  const artifact = outputOf(artifactPath);
  if (!artifact) return failed("The build output path leaves the project.");
  const wdaListenerAfter = wdaPort === undefined ? undefined : yield* wdaListenerPid(wdaPort);
  if (wdaListenerAfter !== wdaListener)
    return failed(
      `WebDriverAgent's listener changed during the build (process ${wdaListener} before, ${wdaListenerAfter ?? "none or several"} after), so the screen it reports could come from the build. Nothing was verified.`,
    );
  if ((yield* gitOutput(runInput.repoPath, ["rev-parse", "HEAD"]))?.trim() !== head)
    return failed(
      `The head moved during the build, so its output cannot be tied to ${head.slice(0, 12)}.`,
      "head_mismatch",
    );
  const made = yield* Effect.promise(() => NodeFS.promises.lstat(artifact).catch(() => null));
  if (
    !made ||
    made.isSymbolicLink() ||
    (platform === "android" ? !made.isFile() : !made.isDirectory())
  )
    return failed(
      `The build finished but made no ${artifactPath}, so there is nothing to verify.`,
      "build_failed",
    );
  // A folder on the way may be a symlink out of the checkout, onto an older build.
  const [realSnapshot, realArtifact] = yield* Effect.promise(() =>
    Promise.all([
      NodeFS.promises.realpath(snapshot).catch(() => null),
      NodeFS.promises.realpath(artifact).catch(() => null),
    ]),
  );
  if (!realSnapshot || !realArtifact?.startsWith(`${realSnapshot}${NodePath.sep}`))
    return failed(
      `The build's ${artifactPath} resolves outside the verifier's checkout, so it may be an older build and was not used.`,
    );
  const mismatch = yield* appIdMismatch(preset, realArtifact);
  if (mismatch) return failed(mismatch, "build_mismatch");
  if (gradleStore && !reused)
    yield* Effect.promise(() => gradleStore.learn(toolCache.GRADLE_USER_HOME));
  let artifactDigest = reused?.digest;
  if (keptAt && reuse && reuseKey && !reused) {
    const digest = yield* Effect.promise(() => keepReusableBuild(realArtifact, keptAt));
    artifactDigest = digest ?? undefined;
    if (digest)
      reuse.set(keptAt, {
        key: reuseKey,
        artifactPath,
        digest,
        recipe,
        log: scrubbedLog(),
        builtAtMs: yield* Clock.currentTimeMillis,
      });
  }
  return {
    repoPath: snapshot,
    freshBuild: {
      artifactPath: realArtifact,
      headRevision: head,
      recipe: artifactDigest ? { ...recipe, artifactDigest } : recipe,
      ...(wdaListener === undefined ? {} : { wdaListenerPid: wdaListener }),
    } satisfies FreshMobileBuild,
    log: scrubbedLog(),
  };
});

// The id the build really made, read from its binary, against the one the preset names.
const appIdMismatch = (preset: VerifierRunInput["preset"], artifact: string) =>
  Effect.promise(async () => {
    if (preset.platform === "android") {
      const made = readApkPackageName(
        await NodeFS.promises.readFile(artifact).catch(() => Buffer.alloc(0)),
      );
      return made && made !== preset.packageName
        ? `The build made ${made}, but the preset's packageName is ${preset.packageName}. Set packageName to ${made}, or use buildEnv to select the flavor whose id is ${preset.packageName}.`
        : null;
    }
    if (preset.platform === "ios") {
      const plist = await NodeFS.promises
        .readFile(NodePath.join(artifact, "Info.plist"))
        .catch(() => null);
      const made = plist ? readInfoPlistStrings(plist)?.get("CFBundleIdentifier") : undefined;
      return made && made !== preset.bundleId
        ? `The build made ${made}, but the preset's bundleId is ${preset.bundleId}. Set bundleId to ${made}, or use buildEnv to select the flavor whose id is ${preset.bundleId}.`
        : null;
    }
    return null;
  });

const reviewError = (err: { readonly message: string }) =>
  new VerifierLauncherError({ reason: "store", message: err.message });

export function executesStep(criterion: VerifierRunInput["criteria"][number], step: string) {
  if (step === "Inspect the start screen.") return true;
  if (criterion.platform !== "web") return false;
  if (step === "Open the start screen.") return parsePersonLook(criterion.expectationText) !== null;
  const click = /^(?:Click|Tap) (?:"([^"\n]+)"|'([^'\n]+)')\.?$/i.exec(step);
  return (
    !!click &&
    parseButtonAction(criterion.expectationText)?.button === (click[1] ?? click[2])?.trim()
  );
}

// A mark is compared with the page text recorded with the screenshot it was drawn on.
export const readAnnotatedScreen = Effect.fn("VerifierRunnerFactory.readAnnotatedScreen")(
  function* (
    proof: ProductionVerifierRunnersOptions["reviewProof"],
    requestId: VerifierRunInput["requestId"],
    annotation: Pick<
      ScreenshotAnnotationRecord,
      "authorId" | "artifactId" | "artifactSha256" | "headSha"
    >,
  ) {
    if (!proof) return "The reviewed screenshot cannot be read on this worker.";
    const viewer = SteeringAuthorId.make(annotation.authorId);
    const shot = Option.getOrUndefined(
      yield* proof.get(ArtifactId.make(annotation.artifactId), viewer),
    );
    if (
      shot?.requestId !== requestId ||
      shot.kind !== "screenshot" ||
      shot.binding.contentSha256 !== annotation.artifactSha256 ||
      shot.binding.headRevision !== annotation.headSha
    )
      return "The reviewed screenshot is not proof of this request.";
    for (const log of yield* proof.listByRequest(requestId, viewer, { runId: shot.runId })) {
      // Web proof records screen text in its console log; iOS and Android proof in its accessibility tree.
      if (
        (log.kind !== "console_log" && log.kind !== "accessibility_tree") ||
        log.binding.attemptId !== shot.binding.attemptId ||
        log.binding.criterionId !== shot.binding.criterionId ||
        log.binding.headRevision !== shot.binding.headRevision ||
        log.binding.buildId !== shot.binding.buildId
      )
        continue;
      const screen = recordedScreenText(
        (yield* proof.readBytes(log.artifactId, viewer)).bytes,
        shot.artifactId,
      );
      if (screen) return screen;
    }
    return "The reviewed screenshot has no recorded page text to compare with.";
  },
  Effect.catch((error) =>
    Effect.succeed(`The reviewed screenshot's page text could not be read: ${error.message}`),
  ),
);

const pendingReview = Effect.fn("VerifierRunnerFactory.pendingReview")(function* (
  store: ProductionVerifierRunnersOptions["reviewStore"],
  input: VerifierRunInput,
  ctx: VerifierExecutionContext,
  proof?: ProductionVerifierRunnersOptions["reviewProof"],
) {
  if (!store) return undefined;
  const pending = yield* store
    .listScreenshotAnnotations({
      projectId: input.projectId,
      requestId: input.requestId,
      includeHistorical: false,
    })
    .pipe(Effect.mapError(reviewError));
  const session = yield* store
    .getSessionByRequest(input.requestId)
    .pipe(
      Effect.catch((err) =>
        err.reason === "not_found" && !pending.length
          ? Effect.undefined
          : Effect.fail(reviewError(err)),
      ),
    );
  if (!session || (!pending.length && !session.frozenCriteria)) return undefined;
  if (session.projectId !== input.projectId || session.intentRevision !== input.intentRevision) {
    return yield* reviewError({
      message: "Screenshot review does not match the current project and revision.",
    });
  }
  // CriterionSpec contains only the observation. The accepted setup and steps live in the session.
  const scenarios = session.frozenCriteria;
  const byId = new Map(scenarios?.map((row) => [row.criterionId.trim(), row]));
  const unsupported =
    scenarios !== null &&
    (byId.size !== scenarios.length ||
      scenarios.filter((row) => row.platform === input.preset.platform).length !==
        input.criteria.length ||
      scenarios.some(
        (row) =>
          ctx.criterionPlatform && ctx.criterionPlatform(row.criterionId.trim()) !== row.platform,
      ) ||
      input.criteria.some((criterion) => {
        const scenario = byId.get(criterion.criterionId);
        return (
          !scenario ||
          scenario.platform !== criterion.platform ||
          scenario.title.trim() !== criterion.title ||
          criterion.scopeStepIds.length !== 1 ||
          scenario.stepId?.trim() !== criterion.scopeStepIds[0] ||
          scenario.expectedObservations.join("; ").trim() !== criterion.expectationText ||
          (scenario.setup.trim() !== "" && scenario.setup.trim() !== "Open the candidate build.") ||
          (parseWebExpectation(criterion.expectationText)
            ? !matchesWebSteps(criterion.platform, scenario.steps, criterion.expectationText)
            : scenario.steps.length !== 1 || !executesStep(criterion, scenario.steps[0]!.trim()))
        );
      }));
  const annotations: Array<(typeof pending)[number]> = [];
  const marks: WebAnnotationMark[] = [];
  for (const annotation of pending) {
    const priorId = `visible:${session.sessionId}:${annotation.intentRevision}`;
    const criterionId =
      annotation.criterionId === priorId
        ? `visible:${session.sessionId}:${session.intentRevision}`
        : annotation.criterionId;
    // The pipeline launches each platform separately. Only the assigned verifier records its marks.
    const platform = byId.get(criterionId)?.platform;
    if (
      platform &&
      platform !== input.preset.platform &&
      ctx.criterionPlatform?.(criterionId) === platform
    )
      continue;
    annotations.push(annotation);
    if (
      annotation.intentRevision >= input.intentRevision ||
      annotation.headSha === input.headRevision ||
      !input.criteria.some((c) => c.criterionId === criterionId) ||
      !annotation.marks.length ||
      new Set(annotation.marks.map((m) => m.n)).size !== annotation.marks.length
    ) {
      return yield* reviewError({
        message: "No matching revised candidate and criterion for screenshot review.",
      });
    }
    const annotatedScreen: ScreenText | string | undefined = proof
      ? yield* readAnnotatedScreen(proof, input.requestId, annotation)
      : undefined;
    for (const mark of annotation.marks) {
      marks.push({
        markId: `${annotation.annotationId}:${mark.n}`,
        reviewId: annotation.annotationId,
        criterionId,
        note: mark.comment,
        ...(annotatedScreen !== undefined ? { annotatedScreen } : {}),
        region: {
          x: mark.x,
          y: mark.y,
          ...(mark.w !== undefined ? { width: mark.w } : {}),
          ...(mark.h !== undefined ? { height: mark.h } : {}),
        },
      });
    }
  }
  if (!annotations.length && !unsupported) return undefined;
  const record = Effect.fn("VerifierRunnerFactory.recordReviews")(function* (
    results: ReadonlyArray<WebMarkDisposition> = [],
    verifyAuthority?: VerifierExecutionContext["verifyAuthority"],
    uncheckedReason = "No observation matched this mark.",
  ) {
    const current = yield* store
      .getSessionByRequest(input.requestId)
      .pipe(Effect.mapError(reviewError));
    if (
      current.sessionId !== session.sessionId ||
      current.intentRevision !== input.intentRevision
    ) {
      return yield* reviewError({ message: "The screenshot review changed during verification." });
    }
    for (const annotation of annotations) {
      const dispositions = annotation.marks.map((mark) => {
        const result = results.find(
          (item) =>
            item.reviewId === annotation.annotationId &&
            item.markId === `${annotation.annotationId}:${mark.n}`,
        );
        return {
          markNumber: mark.n,
          result: result?.status ?? ("unchecked" as const),
          reason: result?.reason ?? uncheckedReason,
        };
      });
      if (verifyAuthority) yield* verifyAuthority;
      yield* store
        .recordAnnotationDispositions({
          annotationId: annotation.annotationId,
          sessionId: session.sessionId,
          intentRevision: input.intentRevision,
          dispositions,
        })
        .pipe(Effect.mapError(reviewError));
    }
  });
  const block = Effect.fn("VerifierRunnerFactory.blockUnsupportedScenario")(function* (
    manifest: PluginManifest,
    ctx: VerifierExecutionContext,
  ) {
    const detail = "No check completed. Review the verifier setup and retry.";
    if (annotations.length) yield* record([], ctx.verifyAuthority, detail);
    return makeBlockedRunOutput(
      manifest,
      input.preset.platform,
      input,
      ctx,
      "unsupported_scenario",
      "no_check_executed",
      detail,
      yield* Clock.currentTimeMillis,
    );
  });
  return { marks, record, block: unsupported ? block : undefined };
});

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

      const blockedBuild = Effect.fn("VerifierRunnerFactory.web.blockedBuild")(function* (
        cause: BlockedCause,
        detail: string,
      ) {
        const review = yield* pendingReview(options.reviewStore, runInput, ctx);
        if (review) yield* review.record([], ctx.verifyAuthority, detail);
        return makeBlockedRunOutput(
          WEB_VERIFIER_MANIFEST,
          "web",
          runInput,
          ctx,
          "missing_candidate_build",
          cause,
          detail,
          recordedAtMs,
        );
      });

      let verificationPath = runInput.repoPath;
      let candidateBuildDir: string | undefined;
      let candidateBuildDigest: string | undefined;
      let cleanBuildNote: string | undefined;
      if (webOpts.serveImmutableBuildDir !== false) {
        // Finished builds may have their workspace swept; that is not a checkout failure.
        const workspaceRemoved = yield* Effect.promise(() =>
          NodeFS.promises.lstat(runInput.repoPath).then(
            () => false,
            (error: NodeJS.ErrnoException) => error.code === "ENOENT",
          ),
        );
        if (workspaceRemoved)
          return yield* blockedBuild(
            "other",
            "This build’s workspace was removed after it finished, so it cannot be verified again. Start a new build to verify it.",
          );
        const presetRecord = runInput.preset as unknown as Record<string, unknown>;
        // The web preset's schema requires it.
        const buildCommand = runInput.preset.buildCommand ?? "";
        const configuredOutputDir =
          typeof presetRecord.buildOutputDir === "string" &&
          presetRecord.buildOutputDir.trim().length > 0
            ? presetRecord.buildOutputDir.trim()
            : webOpts.buildOutputDir?.trim() || "dist";
        const rawOutputDir = webOutputDir(buildCommand, configuredOutputDir);
        if (webOpts.runPresetBuildCommand === true) {
          const snapshot = yield* snapshotCandidate(runInput.repoPath, runInput.headRevision).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (!snapshot)
            return yield* blockedBuild(
              "head_mismatch",
              "Could not check out the pinned candidate commit for verification.",
            );
          verificationPath = TrimmedNonEmptyString.make(snapshot);
        }
        const resolvedRepoRoot = yield* Effect.promise(() =>
          NodeFS.promises
            .realpath(verificationPath)
            .catch(() => NodePath.resolve(verificationPath)),
        );
        const resolvedBuildDir = NodePath.resolve(resolvedRepoRoot, rawOutputDir);
        const isContained =
          resolvedBuildDir !== resolvedRepoRoot &&
          resolvedBuildDir.startsWith(`${resolvedRepoRoot}${NodePath.sep}`);

        if (!isContained) {
          return yield* blockedBuild(
            "build_mismatch",
            `Candidate build output directory "${rawOutputDir}" escapes candidate workspace root.`,
          );
        }

        if (webOpts.runPresetBuildCommand === true) {
          // The snapshot contains only committed files. Do not delete source files or
          // traverse an output path redirected by a symlink in the committed tree.
          const safeOutput = yield* isUnusedOutputDir(resolvedRepoRoot, resolvedBuildDir);
          if (!safeOutput)
            return yield* blockedBuild(
              "build_mismatch",
              "A clean build requires an unused output directory. Remove tracked output or links from the commit, or select a new directory.",
            );
          const buildRes = yield* runValidatedPresetBuild(
            resolvedRepoRoot,
            buildCommand,
            resolvedBuildDir,
            runInput.repoPath,
          );
          if (buildRes.status !== "passed")
            return yield* blockedBuild("build_mismatch", buildRes.detail);
          cleanBuildNote = buildRes.note;
        }

        const digestInfo = yield* Effect.tryPromise({
          try: async () =>
            (await NodeFS.promises.realpath(resolvedBuildDir)) === resolvedBuildDir
              ? computeBuildDirectoryDigest(resolvedBuildDir)
              : null,
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));

        // H-8: Never silently fall back to static preset.targetUrl when serveImmutableBuildDir is enabled!
        if (digestInfo === null || digestInfo.realBuildDir !== resolvedBuildDir) {
          return yield* blockedBuild(
            "build_mismatch",
            `No safe build found in "${rawOutputDir}". Write fresh regular files there without links and rerun verification.`,
          );
        }

        candidateBuildDir = digestInfo.realBuildDir;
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
                        cleanBuildNote !== undefined &&
                        actual.buildId === `web-build:${candidateBuildDigest?.slice(0, 24)}` &&
                        actual.headRevision === runInput.headRevision &&
                        runInput.buildId.startsWith(
                          `build:${runInput.headRevision.slice(0, 12)}:`,
                        ) &&
                        /^build:[0-9a-f]{12}:[0-9a-f]{12}$/.test(runInput.buildId)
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

      const secrets = resolveBoundSecrets(
        ctx.secretBindings,
        runInput.projectId,
        options.secretResolver,
      );
      const review = yield* pendingReview(options.reviewStore, runInput, ctx, options.reviewProof);
      if (review?.block) return yield* review.block(WEB_VERIFIER_MANIFEST, ctx);
      const marks = review?.marks ?? webOpts.marksResolver?.(runInput);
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
          repoPath: verificationPath,
          originalRepo: runInput.repoPath,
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
      if (review) yield* review.record(output.markDispositions, ctx.verifyAuthority);

      if (
        webOpts.onVerifiedBuild &&
        runInput.preset.platform === "web" &&
        candidateBuildDir &&
        candidateBuildDigest &&
        output.buildId === runInput.buildId &&
        output.headRevision === runInput.headRevision &&
        output.observations.length > 0 &&
        output.observations.every(
          (obs) => obs.executed && obs.verdict === "pass" && obs.artifactIds.length > 0,
        ) &&
        runInput.criteria.every((criterion) =>
          output.observations.some((obs) => obs.criterionId === criterion.criterionId),
        )
      ) {
        const target = new URL(runInput.preset.targetUrl);
        if (ctx.verifyAuthority) yield* ctx.verifyAuthority;
        yield* webOpts.onVerifiedBuild({
          projectId: runInput.projectId,
          preset: runInput.preset,
          route: target.pathname + target.search + target.hash,
          requestId: runInput.requestId,
          runId: runInput.runId,
          headRevision: runInput.headRevision,
          buildId: runInput.buildId,
          buildDir: candidateBuildDir,
          buildDigest: candidateBuildDigest,
        });
      }
      return {
        ...output,
        ...(cleanBuildNote !== undefined
          ? {
              observations: output.observations.map((obs) => ({
                ...obs,
                observed: `${obs.observed} ${cleanBuildNote}`,
              })),
            }
          : {}),
        templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
      };
    }, Effect.scoped),
  };
};

// An injected inspector owns the build identity (tests); otherwise the runner builds the head.
const buildForRun = Effect.fn("VerifierRunnerFactory.buildForRun")(function* (
  runInput: VerifierRunInput,
  ctx: VerifierExecutionContext,
  injected: boolean,
  review:
    | {
        readonly record: (
          results: [],
          authority: VerifierExecutionContext["verifyAuthority"],
          reason: string,
        ) => Effect.Effect<void, VerifierLauncherError>;
      }
    | undefined,
  recordedAtMs: number,
  toolCacheDir: string | undefined,
  secrets: Readonly<Record<string, string>>,
  reuse: MobileBuildReuse,
  gradleStore?: ReturnType<typeof makeGradleStore>,
) {
  const preset = runInput.preset;
  if (injected || (preset.platform !== "android" && preset.platform !== "ios")) return {};
  const built = yield* buildMobileAtHead(
    runInput,
    preset.platform,
    preset.platform === "android" ? preset.apkPath : preset.appPath,
    toolCacheDir,
    { registryToken: secrets[REGISTRY_TOKEN_SECRET], reuse, gradleStore },
  );
  const logs = built.log
    ? yield* recordBuildLog(runInput, ctx, built.log, recordedAtMs)
    : new Map();
  const logFor = (criterionId: string): ReadonlyArray<ArtifactId> => {
    const id = logs.get(criterionId);
    return id ? [id] : [];
  };
  if ("detail" in built) {
    if (review) yield* review.record([], ctx.verifyAuthority, built.detail);
    return {
      blocked: makeBlockedRunOutput(
        preset.platform === "android" ? ANDROID_VERIFIER_MANIFEST : IOS_VERIFIER_MANIFEST,
        preset.platform,
        runInput,
        ctx,
        "missing_candidate_build",
        built.cause,
        built.detail,
        recordedAtMs,
        logFor,
      ),
    };
  }
  return {
    input: {
      originalRepo: runInput.repoPath,
      repoPath: TrimmedNonEmptyString.make(built.repoPath),
      freshBuild: built.freshBuild,
    },
    logFor,
  };
});

/** Every verdict of a verified build links its full build log, pass or not. */
const withBuildLog = <
  O extends { readonly observations: ReadonlyArray<VerifierCriterionObservation> },
>(
  output: O,
  logFor: ((criterionId: string) => ReadonlyArray<ArtifactId>) | undefined,
): O =>
  logFor
    ? {
        ...output,
        observations: output.observations.map((observation) => ({
          ...observation,
          artifactIds: [...observation.artifactIds, ...logFor(observation.criterionId)],
        })),
      }
    : output;

// Proof is bound to one criterion, so each criterion gets its own record of the same bytes.
const recordBuildLog = Effect.fn("VerifierRunnerFactory.recordBuildLog")(function* (
  runInput: VerifierRunInput,
  ctx: VerifierExecutionContext,
  log: string,
  recordedAtMs: number,
) {
  const bytes = new TextEncoder().encode(log.trim() ? log : "The build wrote no output.\n");
  const contentSha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const ids = new Map<string, ArtifactId>();
  for (const criterion of runInput.criteria) {
    if (criterion.platform !== runInput.preset.platform) continue;
    const artifact = yield* ctx.artifacts
      .record({
        requestId: runInput.requestId,
        runId: runInput.runId,
        stepId: runInput.stepId,
        kind: "console_log",
        mimeType: "text/plain; charset=utf-8",
        binding: {
          buildId: runInput.buildId,
          headRevision: runInput.headRevision,
          attemptId: runInput.attemptId,
          criterionId: criterion.criterionId,
          toolCallId: TrimmedNonEmptyString.make(
            `build-log:${NodeCrypto.createHash("sha256").update(`${runInput.attemptId}:${criterion.criterionId}`).digest("hex").slice(0, 16)}`,
          ),
          contentSha256: Sha256Hex.make(contentSha256),
          intentRevision: runInput.intentRevision,
          viewers: runInput.viewers,
        },
        bytes,
        recordedAtMs,
      })
      .pipe(
        Effect.map((recorded) => recorded.artifactId),
        // A log that cannot be stored must not hide the build's own verdict.
        Effect.catch((error) =>
          Effect.logWarning("Could not store a mobile build log", { error }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
    if (artifact) ids.set(criterion.criterionId, artifact);
  }
  return ids;
});

// Starts Anduril's own WebDriverAgent before the build when nothing answers on the port. Whatever
// already answers there is used as it is; the log below says when that is not Anduril's own.
const startProvisionedWda = Effect.fn("VerifierRunnerFactory.startProvisionedWda")(function* (
  baseDir: string | undefined,
  preset: VerifierRunInput["preset"],
) {
  if (baseDir === undefined || preset.platform !== "ios") return;
  const udid = preset.simulatorUdid?.trim();
  if (preset.wdaPort === undefined || !udid) return;
  const host = nodeDeviceHost({
    platform: yield* HostProcess.Platform,
    arch: yield* HostProcess.Architecture,
    home: yield* HostProcess.HomeDirectory,
    env: yield* HostProcess.Environment,
  });
  const port = preset.wdaPort;
  const reason = yield* Effect.tryPromise({
    try: (signal) => startWdaOnDemand(host, devicePaths(baseDir), { udid, port }, { signal }),
    catch: (cause) => String(cause),
  }).pipe(Effect.catch((detail) => Effect.succeed(detail)));
  if (reason !== null)
    yield* Effect.logInfo("WebDriverAgent was not started for the iOS verifier", { reason, port });
});

const makeIosVerifierRunner = (
  options: ProductionVerifierRunnersOptions,
  reuse: MobileBuildReuse = makeMobileBuildReuse(),
): VerifierPluginRunner => {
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

      const secrets = resolveBoundSecrets(
        ctx.secretBindings,
        runInput.projectId,
        options.secretResolver,
      );
      const review = yield* pendingReview(options.reviewStore, runInput, ctx, options.reviewProof);
      if (review?.block) return yield* review.block(IOS_VERIFIER_MANIFEST, ctx);
      yield* startProvisionedWda(options.deviceBaseDir, runInput.preset);
      const build = yield* buildForRun(
        runInput,
        ctx,
        iosOpts.targetInspector !== undefined,
        review,
        recordedAtMs,
        options.mobileToolCacheDir,
        secrets,
        reuse,
      );
      if (build.blocked) return build.blocked;
      const marks = review?.marks ?? iosOpts.marksResolver?.(runInput);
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
          ...build.input,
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
      if (review) yield* review.record(output.markDispositions, ctx.verifyAuthority);

      return {
        ...withBuildLog(output, build.logFor),
        templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
      };
    }, Effect.scoped),
  };
};

const makeAndroidVerifierRunner = (
  options: ProductionVerifierRunnersOptions,
  reuse: MobileBuildReuse = makeMobileBuildReuse(),
): VerifierPluginRunner => {
  const androidOpts = options.android ?? {};
  const gradleStore = options.mobileToolCacheDir
    ? makeGradleStore(options.mobileToolCacheDir)
    : undefined;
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

      const review = yield* pendingReview(options.reviewStore, runInput, ctx, options.reviewProof);
      if (review?.block) return yield* review.block(ANDROID_VERIFIER_MANIFEST, ctx);
      const secrets = resolveBoundSecrets(
        ctx.secretBindings,
        runInput.projectId,
        options.secretResolver,
      );
      const build = yield* buildForRun(
        runInput,
        ctx,
        androidOpts.targetInspector !== undefined,
        review,
        recordedAtMs,
        options.mobileToolCacheDir,
        secrets,
        reuse,
        gradleStore,
      );
      if (build.blocked) return build.blocked;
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
          ...build.input,
          secrets,
          ...(androidOpts.evaluator !== undefined ? { evaluator: androidOpts.evaluator } : {}),
          ...(review?.marks !== undefined ? { marks: review.marks } : {}),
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
      if (review) yield* review.record(output.markDispositions, ctx.verifyAuthority);

      return {
        ...withBuildLog(output, build.logFor),
        templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
      };
    }, Effect.scoped),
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

  const mobileBuilds = makeMobileBuildReuse();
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
      const runner = makeUnavailableVerifierRunner(manifest, platform, options.reviewStore);
      byPluginName[pluginId] = runner;
      list.push(runner);
    }
  };

  attach(enableWeb, WEB_VERIFIER_PLUGIN_NAME, WEB_VERIFIER_MANIFEST, "web", () =>
    makeWebVerifierRunner(options),
  );
  attach(enableIos, IOS_VERIFIER_PLUGIN_NAME, IOS_VERIFIER_MANIFEST, "ios", () =>
    makeIosVerifierRunner(options, mobileBuilds),
  );
  attach(enableAndroid, ANDROID_VERIFIER_PLUGIN_NAME, ANDROID_VERIFIER_MANIFEST, "android", () =>
    makeAndroidVerifierRunner(options, mobileBuilds),
  );

  return {
    byPluginName,
    verifierRunners: list,
    get: (pluginName: string) => byPluginName[pluginName as VerifierPluginId],
  };
};

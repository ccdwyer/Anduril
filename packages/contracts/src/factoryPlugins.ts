import * as Schema from "effect/Schema";

import {
  ForwardCompatibleOptional,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "./factory.ts";
import {
  ArtifactId,
  BlockedCause,
  CriterionId,
  CriterionSpec,
  Sha256Hex,
} from "./factoryEvidence.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * B2-5 / B2-6 / B2-8: plugin manifests, project bindings, and portable verifier preset schemas
 * for both React Web (Vite) and Expo iOS Simulator without repo-specific or host-specific hacks.
 */

export const PluginKind = Schema.Literals(["intake", "verifier", "preview", "harness", "action"]);
export type PluginKind = typeof PluginKind.Type;

export const PluginManifest = Schema.Struct({
  name: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  kind: PluginKind,
  capabilities: Schema.Array(TrimmedNonEmptyString),
  secretNames: Schema.Array(TrimmedNonEmptyString),
  configSchema: Schema.Record(Schema.String, Schema.Json),
});
export type PluginManifest = typeof PluginManifest.Type;

export const PluginProjectBinding = Schema.Struct({
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  config: Schema.Record(Schema.String, Schema.Json),
  secretBindings: Schema.Record(Schema.String, TrimmedNonEmptyString),
  updatedAtMs: NonNegativeInt,
});
export type PluginProjectBinding = typeof PluginProjectBinding.Type;

export const VerifierPlatform = Schema.Literals(["web", "ios", "android"]);
export type VerifierPlatform = typeof VerifierPlatform.Type;

export const VerifierAccountProviderConfig = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("none"),
  }),
  Schema.Struct({
    mode: Schema.Literal("script"),
    command: TrimmedNonEmptyString,
    args: Schema.optional(Schema.Array(Schema.String)),
    envSecretNames: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    timeoutMs: Schema.optional(PositiveInt),
  }),
  Schema.Struct({
    mode: Schema.Literal("http_fixture"),
    endpointUrl: TrimmedNonEmptyString,
    method: Schema.optional(Schema.Literals(["GET", "POST"])),
    authSecretName: Schema.optional(TrimmedNonEmptyString),
    timeoutMs: Schema.optional(PositiveInt),
  }),
]);
export type VerifierAccountProviderConfig = typeof VerifierAccountProviderConfig.Type;

export const VerifierLoginConfig = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("none"),
  }),
  Schema.Struct({
    mode: Schema.Literal("credentials"),
    loginPath: Schema.optional(TrimmedNonEmptyString),
    usernameSelector: Schema.optional(TrimmedNonEmptyString),
    passwordSelector: Schema.optional(TrimmedNonEmptyString),
    submitSelector: Schema.optional(TrimmedNonEmptyString),
    usernameSecretName: TrimmedNonEmptyString,
    passwordSecretName: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    mode: Schema.Literal("custom"),
    scriptCommand: TrimmedNonEmptyString,
    args: Schema.optional(Schema.Array(Schema.String)),
    envSecretNames: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  }),
]);
export type VerifierLoginConfig = typeof VerifierLoginConfig.Type;

/**
 * Mobile build fields shared by the iOS and Android presets. A preset names either a
 * `buildCommand` (one command, or several joined by `&&`, run without a shell) or a built-in
 * `buildRecipe`.
 */
export const MobileBuildRecipeConfig = Schema.Struct({
  /** `expo`: prebuild when the platform folder is not committed, then pods, then xcodebuild or Gradle. */
  kind: Schema.Literal("expo"),
  configuration: Schema.optional(Schema.Literals(["Release", "Debug"])),
});
export type MobileBuildRecipeConfig = typeof MobileBuildRecipeConfig.Type;

/** An environment variable name a preset may set for its build. */
export const BuildEnvName = Schema.String.check(Schema.isPattern(/^[A-Z_][A-Z0-9_]*$/));

/** A private npm registry the restore reads from, with the token bound to the verifier. */
export const MobilePrivateRegistry = Schema.Struct({
  url: TrimmedNonEmptyString,
  /** A package scope served by this registry, such as `@acme`; without one it serves every package. */
  scope: Schema.optional(TrimmedNonEmptyString),
});
export type MobilePrivateRegistry = typeof MobilePrivateRegistry.Type;

const mobileBuildFields = {
  buildCommand: Schema.optional(TrimmedNonEmptyString),
  buildRecipe: Schema.optional(MobileBuildRecipeConfig),
  buildEnv: Schema.optional(Schema.Record(BuildEnvName, Schema.String)),
  privateRegistry: Schema.optional(MobilePrivateRegistry),
  /** The whole verification's time limit, build included (default 20 minutes). */
  verificationBudgetMs: Schema.optional(PositiveInt),
};

/**
 * How the project runs a chosen set of its tests, used to prove a bug fix on the base and head
 * commits. An argv run without a shell: `{files}` expands to the test files and `{report}` to the
 * JUnit XML report path the command must write.
 */
export const PresetTestCommand = Schema.Struct({
  command: Schema.NonEmptyArray(TrimmedNonEmptyString),
  /** Run in each fresh checkout first, such as a frozen-lockfile install. */
  setupCommand: Schema.optional(Schema.NonEmptyArray(TrimmedNonEmptyString)),
  /** Each command's time limit (default 10 minutes). */
  timeoutMs: Schema.optional(PositiveInt),
});
export type PresetTestCommand = typeof PresetTestCommand.Type;

/**
 * A check on the merged tree after each child of a feature is integrated, even when Git merged it
 * cleanly. `paths` are globs from the repository root, such as `apps/web/src/i18n/*.json`.
 */
export const IntegrationContentCheck = Schema.Union([
  /** Each matching file must be valid JSON with no key repeated inside one object. */
  Schema.Struct({
    kind: Schema.Literal("json_unique_keys"),
    name: TrimmedNonEmptyString,
    paths: Schema.NonEmptyArray(TrimmedNonEmptyString),
  }),
  /**
   * In each matching file, the first capture group of `pattern` must never match the same text
   * twice, such as `^\s*"([\w.]+)":` for the keys of a registry written as code.
   */
  Schema.Struct({
    kind: Schema.Literal("unique_matches"),
    name: TrimmedNonEmptyString,
    paths: Schema.NonEmptyArray(TrimmedNonEmptyString),
    pattern: TrimmedNonEmptyString,
  }),
]);
export type IntegrationContentCheck = typeof IntegrationContentCheck.Type;

/**
 * Adds to the built-in redaction of HTTP details a web verifier keeps as evidence: response headers
 * it may record, and query parameters whose values are always masked. Defaults stay in force.
 */
export const HttpDiagnosticsConfig = Schema.Struct({
  allowHeaders: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  sensitiveQueryParams: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type HttpDiagnosticsConfig = typeof HttpDiagnosticsConfig.Type;

// Applies to features, not to one platform: every preset of a project may add checks.
const integrationFields = {
  mergeChecks: Schema.optional(Schema.Array(IntegrationContentCheck)),
};

export const WebVerifierPresetConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  presetId: TrimmedNonEmptyString,
  platform: Schema.Literal("web"),
  description: Schema.optional(Schema.String),
  tests: Schema.optional(PresetTestCommand),
  /** Whether Sentry and Bugsnag items count as bug tickets (default true). */
  errorTrackerBugs: Schema.optional(Schema.Boolean),
  ...integrationFields,
  buildCommand: TrimmedNonEmptyString,
  previewCommand: TrimmedNonEmptyString,
  targetUrl: TrimmedNonEmptyString,
  browserDriver: Schema.optional(Schema.Literals(["chromium", "playwright", "argent"])),
  headless: Schema.optional(Schema.Boolean),
  viewport: Schema.optional(
    Schema.Struct({
      width: PositiveInt,
      height: PositiveInt,
    }),
  ),
  readyCheckPath: Schema.optional(TrimmedNonEmptyString),
  accountProvider: VerifierAccountProviderConfig,
  login: VerifierLoginConfig,
  timeoutMs: Schema.optional(PositiveInt),
  /** How long a clicked action's result may take to appear (default 5 s); the no-click control waits as long. */
  actionResultTimeoutMs: Schema.optional(PositiveInt),
  /** Relative build output directory; the runner's default applies when omitted. */
  buildOutputDir: Schema.optional(TrimmedNonEmptyString),
  httpDiagnostics: Schema.optional(HttpDiagnosticsConfig),
});
export type WebVerifierPresetConfig = typeof WebVerifierPresetConfig.Type;

/** Identifies a screen: it is on screen when any one of these texts or accessibility ids is. */
export const MobileScreenMarker = Schema.Struct({
  texts: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** iOS accessibility identifiers or Android resource ids (a React Native `testID`). */
  ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MobileScreenMarker = typeof MobileScreenMarker.Type;

/** Run after launch, before any criterion is judged: taps an element when it is on screen. */
export const MobileSetupStep = Schema.Struct({
  tap: Schema.Struct({
    text: Schema.optional(TrimmedNonEmptyString),
    id: Schema.optional(TrimmedNonEmptyString),
  }),
  /** How many times to look for the element and tap it (default 1). */
  maxTries: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
  /** How long to wait for the element to appear before moving on (default 5000 ms). */
  waitMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))),
});
export type MobileSetupStep = typeof MobileSetupStep.Type;

/** An element on screen, by accessibility id (a React Native `testID`) or by the text it shows. */
export const MobileElementSelector = Schema.Struct({
  text: Schema.optional(TrimmedNonEmptyString),
  id: Schema.optional(TrimmedNonEmptyString),
});
export type MobileElementSelector = typeof MobileElementSelector.Type;

/**
 * The app's own sign-in screen, driven after launch with the account `login` names (or the one
 * the account provider returns).
 */
export const MobileSignIn = Schema.Struct({
  usernameField: MobileElementSelector,
  /** The password field; it must be a secure field, so screenshots never show what is typed. */
  secureField: MobileElementSelector,
  submitButton: MobileElementSelector,
  /** On screen once sign-in worked; no criterion is judged before it appears. */
  signedIn: MobileScreenMarker,
  /** On screen when the app refused the account, such as "Wrong password". */
  failed: Schema.optional(MobileScreenMarker),
});
export type MobileSignIn = typeof MobileSignIn.Type;

/** Starts the app signed in with a session token from the project's bound secrets. */
export const MobileSession = Schema.Struct({
  /** The bound secret that holds the token, one of the manifest's secret names. */
  binding: TrimmedNonEmptyString,
  /** A deep link with `{token}` where the token goes; it takes the place of `launchUrl`. */
  launchUrl: Schema.optional(TrimmedNonEmptyString),
  /** Set to the token: a launch environment variable on iOS, an intent string extra on Android. */
  launchEnv: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))),
  /** On screen once the session took; no criterion is judged before it appears. */
  signedIn: Schema.optional(MobileScreenMarker),
});
export type MobileSession = typeof MobileSession.Type;

// How a mobile verifier knows the app has started and which screen is in front.
const mobileScreenFields = {
  /** The launch has finished once this is on screen (default: a steady screen past the splash). */
  readyMarker: Schema.optional(MobileScreenMarker),
  /** Markers for screens criteria name, keyed by name: "home" for "The home screen shows …". */
  screens: Schema.optional(Schema.Record(Schema.String, MobileScreenMarker)),
  setupSteps: Schema.optional(Schema.Array(MobileSetupStep)),
  signIn: Schema.optional(MobileSignIn),
  session: Schema.optional(MobileSession),
  /** Lets setup steps and sign-in tap elements whose label looks like it changes data. */
  allowDataChangingTaps: Schema.optional(Schema.Boolean),
};

export const IosVerifierPresetConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  presetId: TrimmedNonEmptyString,
  platform: Schema.Literal("ios"),
  description: Schema.optional(Schema.String),
  tests: Schema.optional(PresetTestCommand),
  /** Whether Sentry and Bugsnag items count as bug tickets (default true). */
  errorTrackerBugs: Schema.optional(Schema.Boolean),
  ...integrationFields,
  ...mobileBuildFields,
  bundleId: TrimmedNonEmptyString,
  appLinkSchemes: Schema.Array(TrimmedNonEmptyString),
  launchUrl: Schema.optional(TrimmedNonEmptyString),
  appPath: Schema.optional(TrimmedNonEmptyString),
  /** Repository folders outside the app folder that the app builds from, such as shared packages. */
  sourcePaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  simulatorDriver: Schema.optional(Schema.Literals(["simctl", "argent"])),
  simulatorDeviceName: Schema.optional(TrimmedNonEmptyString),
  simulatorUdid: Schema.optional(TrimmedNonEmptyString),
  /** WebDriverAgent on the verification host, reached at http://127.0.0.1:<port> only. */
  wdaPort: Schema.optional(PositiveInt),
  resetMode: Schema.optional(Schema.Literals(["uninstall_reinstall", "erase_boot"])),
  derivedDataDir: Schema.optional(TrimmedNonEmptyString),
  agentHome: Schema.optional(TrimmedNonEmptyString),
  toolPaths: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  accountProvider: VerifierAccountProviderConfig,
  login: VerifierLoginConfig,
  timeoutMs: Schema.optional(PositiveInt),
  /** How long one simulator boot may take, apart from timeoutMs (default 10 minutes, at most 30). */
  bootTimeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_800_000 })),
  ),
  ...mobileScreenFields,
});
export type IosVerifierPresetConfig = typeof IosVerifierPresetConfig.Type;

export const AndroidVerifierPresetConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  presetId: TrimmedNonEmptyString,
  platform: Schema.Literal("android"),
  description: Schema.optional(Schema.String),
  tests: Schema.optional(PresetTestCommand),
  /** Whether Sentry and Bugsnag items count as bug tickets (default true). */
  errorTrackerBugs: Schema.optional(Schema.Boolean),
  ...integrationFields,
  ...mobileBuildFields,
  packageName: TrimmedNonEmptyString,
  appLinkSchemes: Schema.Array(TrimmedNonEmptyString),
  launchUrl: Schema.optional(TrimmedNonEmptyString),
  apkPath: Schema.optional(TrimmedNonEmptyString),
  /** Repository folders outside the app folder that the app builds from, such as shared packages. */
  sourcePaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  emulatorDriver: Schema.optional(Schema.Literals(["adb", "agent_device"])),
  emulatorAvdName: Schema.optional(TrimmedNonEmptyString),
  emulatorSerial: Schema.optional(TrimmedNonEmptyString),
  hostId: Schema.optional(TrimmedNonEmptyString),
  deviceId: Schema.optional(TrimmedNonEmptyString),
  resetMode: Schema.optional(Schema.Literals(["uninstall_reinstall", "wipe_data"])),
  toolPaths: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  accountProvider: VerifierAccountProviderConfig,
  login: VerifierLoginConfig,
  timeoutMs: Schema.optional(PositiveInt),
  ...mobileScreenFields,
});
export type AndroidVerifierPresetConfig = typeof AndroidVerifierPresetConfig.Type;

export const VerifierPresetConfig = Schema.Union([
  WebVerifierPresetConfig,
  IosVerifierPresetConfig,
  AndroidVerifierPresetConfig,
]);
export type VerifierPresetConfig = typeof VerifierPresetConfig.Type;

export const VerifierRunInput = Schema.Struct({
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  projectId: ProjectId,
  intentRevision: FactoryIntentRevision,
  headRevision: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  repoPath: TrimmedNonEmptyString,
  viewers: Schema.NonEmptyArray(SteeringAuthorId),
  criteria: Schema.Array(CriterionSpec),
  preset: VerifierPresetConfig,
});
export type VerifierRunInput = typeof VerifierRunInput.Type;

/** Verifier plugins emit pass, fail, or blocked; only projectOwner grants an exception waiver. */
export const VerifierCriterionObservation = Schema.Struct({
  criterionId: CriterionId,
  expected: Schema.String,
  observed: Schema.String,
  verdict: Schema.Literals(["pass", "fail", "blocked"]),
  executed: Schema.Boolean,
  blockedCause: Schema.NullOr(BlockedCause),
  artifactIds: Schema.Array(ArtifactId),
});
export type VerifierCriterionObservation = typeof VerifierCriterionObservation.Type;

export const VerifierRunOutput = Schema.Struct({
  pluginName: TrimmedNonEmptyString,
  pluginVersion: TrimmedNonEmptyString,
  platform: VerifierPlatform,
  headRevision: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  templateRef: TrimmedNonEmptyString,
  observations: Schema.Array(VerifierCriterionObservation),
  recordedAtMs: NonNegativeInt,
});
export type VerifierRunOutput = typeof VerifierRunOutput.Type;

export const FACTORY_PLUGIN_WS_METHODS = {
  list: "factory.plugins.list",
  bindProject: "factory.plugins.bindProject",
  setEnabled: "factory.plugins.setEnabled",
  setModelPrice: "factory.plugins.setModelPrice",
  setBuilds: "factory.plugins.setBuilds",
  firstVersion: "factory.plugins.firstVersion",
  saveFirstVersion: "factory.plugins.saveFirstVersion",
} as const;

export const FactoryPluginsListInput = Schema.Struct({
  phoneSetup: Schema.optionalKey(Schema.Literals(["android", "ios"])),
  projectId: Schema.optional(ProjectId),
  kind: Schema.optional(PluginKind),
});
export type FactoryPluginsListInput = typeof FactoryPluginsListInput.Type;

export const FACTORY_NOTIFICATIONS_PLUGIN = TrimmedNonEmptyString.make(
  "factory.action.notifications",
);
export const NotificationRule = Schema.Struct({
  trigger: Schema.Literals(["needs_attention", "blocked", "done", "lane_entered", "waiting"]),
  target: TrimmedNonEmptyString,
  workflowId: Schema.optional(TrimmedNonEmptyString),
  nodeId: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
});
export type NotificationRule = typeof NotificationRule.Type;
export const FACTORY_PRODUCTS_PLUGIN = TrimmedNonEmptyString.make("factory.project.products");
/** Saved in place of a build command for a website that needs none. */
export const PLAIN_SITE = "static";
export type PlainSiteReason =
  | "build"
  | "package"
  | "server"
  | "source"
  | "folder"
  | "missing"
  | "link"
  | "clash"
  | "large"
  | "case"
  | "reserved"
  | "name"
  | "unread";
export const PlainSiteRefusal = Schema.Struct({
  /** A PlainSiteReason, but open: an app that does not know a newer one still reads the whole answer. */
  reason: Schema.String,
  /** The committed file or folder that decided it. */
  file: Schema.optionalKey(Schema.String),
});
export type PlainSiteRefusal = typeof PlainSiteRefusal.Type;
export const FactoryProducts = Schema.Literals(["web", "phone", "both", "other"]);
export type FactoryProducts = typeof FactoryProducts.Type;

export const PROJECT_CHECKS = TrimmedNonEmptyString.make("factory.project-checks");
export const projectScripts = ["test", "check", "lint", "build", "typecheck"] as const;
export const FactoryCheckScript = Schema.Literals(projectScripts);
export type FactoryCheckScript = typeof FactoryCheckScript.Type;
export const projectCommand = (script: FactoryCheckScript) =>
  script === "test" ? "npm test" : "npm run " + script;
export const FACTORY_BUILDER_MODEL_PLUGIN = TrimmedNonEmptyString.make("factory.builder.model");
export const FactoryBuilderProvider = Schema.Literals(["claude", "codex", "grok", "gemini"]);
export const FactoryBuilderModelConfig = Schema.Struct({
  providerFamily: FactoryBuilderProvider,
  model: TrimmedNonEmptyString,
  effort: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FactoryBuilderModelConfig = typeof FactoryBuilderModelConfig.Type;
export const MIN_MODEL_TOKEN_PRICE = 0.0001;
const tokenPrice = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(MIN_MODEL_TOKEN_PRICE),
  Schema.isLessThanOrEqualTo(1_000_000),
);
export const FactoryModelPrice = Schema.Struct({
  inputUsdPer1M: tokenPrice,
  cachedInputUsdPer1M: tokenPrice,
  outputUsdPer1M: tokenPrice,
});
export const FactoryPluginsSetModelPriceInput = Schema.Struct({
  providerFamily: FactoryBuilderProvider,
  model: TrimmedNonEmptyString.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^[a-zA-Z0-9._:/@[\]-]+$/),
  ),
  price: Schema.NullOr(FactoryModelPrice),
  overrideBuiltIn: Schema.Boolean,
  expectedUpdatedAtMs: Schema.NullOr(NonNegativeInt),
});
export type FactoryPluginsSetModelPriceInput = typeof FactoryPluginsSetModelPriceInput.Type;
export const FactoryPluginsSetModelPriceResult = Schema.Struct({ saved: Schema.Boolean });
export type FactoryPluginsSetModelPriceResult = typeof FactoryPluginsSetModelPriceResult.Type;

export const FACTORY_REPOSITORY_PLUGIN = TrimmedNonEmptyString.make("factory.workspace.repository");
export const FactoryRepositoryConfig = Schema.Struct({
  repoPath: TrimmedNonEmptyString,
  repo: Schema.String,
  baseBranch: TrimmedNonEmptyString,
  worktreeRoot: TrimmedNonEmptyString,
});
export type FactoryRepositoryConfig = typeof FactoryRepositoryConfig.Type;
export const FactoryRepositorySetup = Schema.Union([
  Schema.Struct({
    projectId: ProjectId,
    status: Schema.Literal("not_git"),
    repoPath: Schema.String,
    managed: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...FactoryRepositoryConfig.fields,
    projectId: ProjectId,
    status: Schema.Literals([
      "unbound",
      "configured",
      "managed",
      "no_commit",
      "invalid_origin",
      "invalid_branch",
      "invalid_worktree",
    ]),
    expectedUpdatedAtMs: Schema.NullOr(NonNegativeInt),
  }),
]);
export type FactoryRepositorySetup = typeof FactoryRepositorySetup.Type;

export const FactoryFirstVersionInput = Schema.Struct({ projectId: ProjectId });
export type FactoryFirstVersionInput = typeof FactoryFirstVersionInput.Type;
export const FactoryFirstVersionFile = Schema.Struct({
  path: Schema.String,
  bytes: NonNegativeInt,
  /** Why it starts unticked. A person may tick a likely secret, never a file that is too large. */
  hold: Schema.optionalKey(Schema.Literals(["secret", "too_large"])),
  /** The folder's own `.gitignore` asks Git to keep this likely secret, which wins over leaving it out. */
  keptByIgnore: Schema.optionalKey(Schema.Literal(true)),
});
export type FactoryFirstVersionFile = typeof FactoryFirstVersionFile.Type;
/**
 * Nothing can be saved: a repository around or inside the folder, too much in it, or staged content
 * that the folder does not hold and a save would drop.
 */
const FactoryFirstVersionRefused = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.Literals([
    "inside_repository",
    "contains_repository",
    "too_many",
    "too_big",
    "staged",
  ]),
  folders: Schema.Array(Schema.String),
});
export const FactoryFirstVersion = Schema.Union([
  FactoryFirstVersionRefused,
  Schema.Struct({
    status: Schema.Literal("ready"),
    /** Covers every listed path and its content, so a save can tell that nothing changed. */
    fingerprint: Sha256Hex,
    files: Schema.Array(FactoryFirstVersionFile),
    /** Dependency, build and cache folders, and links that lead outside the folder. */
    leftOut: Schema.Array(Schema.String),
    /** How many more there are than `leftOut` names. */
    moreLeftOut: Schema.optionalKey(NonNegativeInt),
    /** The listed `.gitignore` is a suggestion that is not in the folder yet. */
    suggestedIgnore: Schema.Boolean,
    /** Git knows no name for this person on this computer. */
    needsName: Schema.Boolean,
  }),
]);
export type FactoryFirstVersion = typeof FactoryFirstVersion.Type;
export const FactorySaveFirstVersionInput = Schema.Struct({
  projectId: ProjectId,
  fingerprint: Sha256Hex,
  paths: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(2001)),
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
});
export type FactorySaveFirstVersionInput = typeof FactorySaveFirstVersionInput.Type;
export const FactorySaveFirstVersionResult = Schema.Union([
  FactoryFirstVersionRefused,
  Schema.Struct({ status: Schema.Literals(["saved", "changed"]) }),
]);
export type FactorySaveFirstVersionResult = typeof FactorySaveFirstVersionResult.Type;

/**
 * A secret a verifier's manifest declares, as one project binds it. Never the value: only the
 * server-only variable that holds it and whether the running server has that variable.
 */
export const FactoryVerifierSecretStatus = Schema.Struct({
  pluginName: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  /** The project's own variable for this secret, the only one a binding may name. */
  variable: Schema.String,
  /** The variable the binding names, or null while the secret is not bound. */
  boundVariable: Schema.NullOr(Schema.String),
  /** Whether the running server has a non-empty value for the bound variable. */
  present: Schema.Boolean,
});
export type FactoryVerifierSecretStatus = typeof FactoryVerifierSecretStatus.Type;

const phoneOptions = Schema.Array(Schema.Struct({ value: Schema.String, source: Schema.String }));
export const PhoneSetupSuggestions = Schema.Struct({
  commands: phoneOptions,
  identifiers: phoneOptions,
  devices: phoneOptions,
});
export type PhoneSetupSuggestions = typeof PhoneSetupSuggestions.Type;
export const FactoryPluginsListResult = Schema.Struct({
  phoneSetup: Schema.optionalKey(PhoneSetupSuggestions),
  repositorySetup: Schema.optional(FactoryRepositorySetup),
  projectScripts: Schema.optional(Schema.Array(FactoryCheckScript)),
  projectChecksNeedLock: Schema.optional(Schema.Boolean),
  intakeSecretPrefix: Schema.optional(Schema.String),
  verifierSecrets: Schema.optional(Schema.Array(FactoryVerifierSecretStatus)),
  /** Whether budget breaches and blocked verifications reach any destination in this project. */
  alertChannel: Schema.optional(
    Schema.Struct({
      configured: Schema.Boolean,
      undeliveredAlerts: NonNegativeInt,
      hasApprovedBuild: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  notificationTargets: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        format: Schema.Literals(["generic", "slack"]),
        /** Without a set `appUrl`, messages to it hold a path instead of a link. Absent on servers
         * without this setting and the "waiting" trigger. */
        appUrl: ForwardCompatibleOptional(Schema.Literals(["set", "missing", "invalid"])),
      }),
    ),
  ),
  notificationReceipts: Schema.optional(
    Schema.Array(
      Schema.Struct({
        seq: NonNegativeInt,
        runId: Schema.String,
        target: Schema.String,
        trigger: Schema.String,
        status: Schema.String,
        atMs: NonNegativeInt,
      }),
    ),
  ),
  plugins: Schema.Array(PluginManifest),
  bindings: Schema.Array(PluginProjectBinding),
});
export type FactoryPluginsListResult = typeof FactoryPluginsListResult.Type;

export const FactoryPluginsBindProjectInput = Schema.Struct({
  expectedUpdatedAtMs: Schema.optional(Schema.NullOr(NonNegativeInt)),
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
  enabled: Schema.optional(Schema.Boolean),
  config: Schema.Record(Schema.String, Schema.Json),
  secretBindings: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
});
export type FactoryPluginsBindProjectInput = typeof FactoryPluginsBindProjectInput.Type;

export const FactoryPluginsBindProjectResult = Schema.Struct({
  binding: PluginProjectBinding,
});
export type FactoryPluginsBindProjectResult = typeof FactoryPluginsBindProjectResult.Type;

export const FactoryPluginsSetEnabledInput = Schema.Struct({
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type FactoryPluginsSetEnabledInput = typeof FactoryPluginsSetEnabledInput.Type;

export const FactoryPluginsSetEnabledResult = Schema.Struct({
  binding: PluginProjectBinding,
});
export type FactoryPluginsSetEnabledResult = typeof FactoryPluginsSetEnabledResult.Type;

/**
 * Builds need a server administrator's permission and the project owner's switch. `allowServer` lets
 * someone who is both grant the permission in the same click.
 */
export const FactoryPluginsSetBuildsInput = Schema.Union([
  Schema.Struct({
    scope: Schema.Literal("project"),
    projectId: ProjectId,
    enabled: Schema.Boolean,
    expectedUpdatedAtMs: Schema.NullOr(NonNegativeInt),
    allowServer: Schema.optionalKey(Schema.Literal(true)),
    expectedServerUpdatedAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  }),
  Schema.Struct({
    scope: Schema.Literal("server"),
    projectId: ProjectId,
    allowed: Schema.Boolean,
    expectedUpdatedAtMs: Schema.NullOr(NonNegativeInt),
  }),
]);
export type FactoryPluginsSetBuildsInput = typeof FactoryPluginsSetBuildsInput.Type;

export const FactoryPluginsSetBuildsResult = Schema.Struct({
  serverAllowed: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type FactoryPluginsSetBuildsResult = typeof FactoryPluginsSetBuildsResult.Type;

export class FactoryPluginError extends Schema.TaggedError<FactoryPluginError>()(
  "FactoryPluginError",
  {
    repositoryIssue: Schema.optional(
      Schema.Literals(["checkout", "branch", "worktree", "origin", "managed"]),
    ),
    /** The repository this folder is a part of, when that is what is wrong with it. */
    outerFolder: Schema.optional(Schema.String),
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "invalid_manifest",
      "invalid_config",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}

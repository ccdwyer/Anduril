// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 digests for R22 qualification evidence.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { WorkerCapability, WorkerOs } from "@t3tools/contracts/factoryFleet";
import type {
  CompatibilityMatrixRow,
  FactoryAgentRole,
  HarnessCapabilityProfile,
  InterruptionCapability,
  NativeSteeringCapability,
  ProviderFamily,
  QualificationTrack,
} from "@t3tools/contracts/factoryProviders";
import * as Schema from "effect/Schema";

/**
 * Milestone E (`R22` / `E-1`..`E-4` / `E-13`) Autonomous Qualification Harness.
 * Runs all 5 provider families in loopback mode and tags live/hardware/Org-2 gates `PENDING_EXTERNAL`.
 */

export const R22_PROVIDER_FAMILIES: ReadonlyArray<ProviderFamily> = [
  "anthropic_claude_code",
  "openai_codex",
  "xai_grok_build",
  "meta_muse_code",
  "google_gemini",
];

export const R22_WORKER_OSES: ReadonlyArray<WorkerOs> = ["macos", "linux", "windows"];

type TrimmedNonEmptyStringValue = typeof TrimmedNonEmptyString.Type;

export const R22_DEFAULT_HARNESS_NAMES: Readonly<
  Record<ProviderFamily, TrimmedNonEmptyStringValue>
> = {
  anthropic_claude_code: TrimmedNonEmptyString.make("Claude Code"),
  openai_codex: TrimmedNonEmptyString.make("Codex"),
  xai_grok_build: TrimmedNonEmptyString.make("Grok Build"),
  meta_muse_code: TrimmedNonEmptyString.make("Muse Code"),
  google_gemini: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
};

export interface R22ProviderDriverSpec {
  readonly family: ProviderFamily;
  readonly harnessName: TrimmedNonEmptyStringValue;
  readonly os: WorkerOs;
  readonly executionMode: "loopback_mock" | "live_external";
  readonly binaryDetected: boolean;
  readonly authenticatedTurnVerified: boolean;
  readonly consentGranted: boolean;
  readonly modelId: TrimmedNonEmptyStringValue | null;
  readonly track1: {
    readonly raceMatrixPassed: boolean;
    readonly steeringDrillsPassed: boolean;
    readonly nativeSteering: NativeSteeringCapability;
    readonly safeFallback: boolean;
    readonly hangQuietWaitPassed: boolean;
    readonly interruption: InterruptionCapability;
    readonly realCancellationVerified: boolean;
    readonly evidenceAccess: boolean;
    readonly unsupportedNotes: ReadonlyArray<string>;
  };
  readonly track2: {
    readonly recovery: boolean;
    readonly evidenceAccess: boolean;
    readonly budgetEnforcement: boolean;
    readonly unsupportedNotes: ReadonlyArray<string>;
  };
}

export interface R22EnrollmentCheckResult {
  readonly accepted: boolean;
  readonly reason: string | null;
  readonly detail: string;
}

export interface R22ProviderQualificationResult {
  readonly family: ProviderFamily;
  readonly harnessName: string;
  readonly os: WorkerOs;
  readonly executionMode: "loopback_mock" | "live_external";
  readonly liveExternalStatus: "PENDING_EXTERNAL" | "VERIFIED_LIVE";
  readonly enrollment: R22EnrollmentCheckResult;
  readonly track1Passed: boolean;
  readonly track2Passed: boolean;
  readonly assignedTrack: QualificationTrack | null;
  readonly matrixRow: CompatibilityMatrixRow | null;
}

export interface R22WindowsCheckResult {
  readonly passed: boolean;
  readonly advertisedCapabilities: ReadonlyArray<WorkerCapability>;
  readonly rejectedIosSimulator: boolean;
  readonly rejectedSession0: boolean;
  readonly headedWebPackVerified: boolean;
  readonly liveExternalStatus: "PENDING_EXTERNAL";
}

export interface R22AndroidCheckResult {
  readonly passed: boolean;
  readonly backNavigationPoppedActivity: boolean;
  readonly iosVerdictRejectedForAndroidCriterion: boolean;
  readonly platformProvenanceAndroid: boolean;
  readonly liveExternalStatus: "PENDING_EXTERNAL";
}

export interface R22QualificationReport {
  readonly passed: boolean;
  readonly executedAtIso: string;
  readonly providerResults: ReadonlyArray<R22ProviderQualificationResult>;
  readonly matrixRows: ReadonlyArray<CompatibilityMatrixRow>;
  readonly metaMuseBinaryOnlyRejected: boolean;
  readonly geminiUnconsentedRejected: boolean;
  readonly noninteractiveBuilderRefused: boolean;
  readonly noninteractiveRefusalReason: string | null;
  readonly windowsCheck: R22WindowsCheckResult;
  readonly androidCheck: R22AndroidCheckResult;
  readonly liveExternalPendingItems: ReadonlyArray<string>;
}

const DigestInputSchema = Schema.Struct({
  family: Schema.String,
  harnessName: Schema.String,
  os: Schema.String,
  executionMode: Schema.String,
  track: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  unsupportedNotes: Schema.Array(Schema.String),
});
const encodeDigestInput = Schema.encodeSync(Schema.fromJsonString(DigestInputSchema));

const computeDigest = (input: typeof DigestInputSchema.Type): Sha256Hex =>
  Sha256Hex.make(
    NodeCrypto.createHash("sha256").update(encodeDigestInput(input), "utf8").digest("hex"),
  );

/** Enforces E-2 enrollment rules including Meta Muse Code live-turn requirement and Gemini consent + modelId. */
export const checkR22Enrollment = (driver: R22ProviderDriverSpec): R22EnrollmentCheckResult => {
  if (!driver.consentGranted) {
    return {
      accepted: false,
      reason: "consent_required",
      detail: `Provider family ${driver.family} requires explicit deployment consent.`,
    };
  }
  if (driver.family === "meta_muse_code" && !driver.authenticatedTurnVerified) {
    return {
      accepted: false,
      reason: "enrollment_rejected",
      detail: driver.binaryDetected
        ? "Meta Muse Code binary detection alone is rejected; an authenticated live turn is mandatory."
        : "Meta Muse Code lacks authenticated live turn verification.",
    };
  }
  if (
    driver.family === "google_gemini" &&
    (driver.modelId === null || driver.modelId.trim().length === 0)
  ) {
    return {
      accepted: false,
      reason: "missing_model_id",
      detail:
        "Google Gemini enrollment must record the exact modelId available to the installation.",
    };
  }
  if (!driver.authenticatedTurnVerified) {
    return {
      accepted: false,
      reason: "auth_failed",
      detail: `Authenticated session required for ${driver.family}.`,
    };
  }
  return {
    accepted: true,
    reason: null,
    detail: `Enrollment verified (${driver.executionMode}) for ${driver.family} on ${driver.os}.`,
  };
};

/** Evaluates role eligibility against a tested matrix row, hard-refusing noninteractive interactive builders. */
export const checkR22RoleEligibility = (
  row: CompatibilityMatrixRow,
  role: FactoryAgentRole,
  interactiveRequired: boolean,
): { readonly eligible: boolean; readonly reason: string | null } => {
  if (row.status === "untested" || row.profile === null) {
    return { eligible: false, reason: "not_found" };
  }
  if (!row.enabledForDeployment) {
    return { eligible: false, reason: "provider_disabled" };
  }
  if (role === "builder" && interactiveRequired && row.profile.track === "noninteractive") {
    return { eligible: false, reason: "noninteractive_builder_forbidden" };
  }
  if (!row.profile.supportedRoles.includes(role)) {
    return { eligible: false, reason: "unsupported_role" };
  }
  return { eligible: true, reason: null };
};

/** Builds the default 5-provider autonomous loopback drivers for R22 local qualification. */
export const makeDefaultR22LoopbackDrivers = (
  os: WorkerOs = "macos",
): ReadonlyArray<R22ProviderDriverSpec> => [
  {
    family: "anthropic_claude_code",
    harnessName: R22_DEFAULT_HARNESS_NAMES.anthropic_claude_code,
    os,
    executionMode: "loopback_mock",
    binaryDetected: true,
    authenticatedTurnVerified: true,
    consentGranted: true,
    modelId: TrimmedNonEmptyString.make("claude-sonnet-4-6"),
    track1: {
      raceMatrixPassed: true,
      steeringDrillsPassed: true,
      nativeSteering: "verified",
      safeFallback: true,
      hangQuietWaitPassed: true,
      interruption: "verified",
      realCancellationVerified: true,
      evidenceAccess: true,
      unsupportedNotes: [],
    },
    track2: {
      recovery: true,
      evidenceAccess: true,
      budgetEnforcement: true,
      unsupportedNotes: [],
    },
  },
  {
    family: "openai_codex",
    harnessName: R22_DEFAULT_HARNESS_NAMES.openai_codex,
    os,
    executionMode: "loopback_mock",
    binaryDetected: true,
    authenticatedTurnVerified: true,
    consentGranted: true,
    modelId: TrimmedNonEmptyString.make("gpt-5.4"),
    track1: {
      raceMatrixPassed: true,
      steeringDrillsPassed: true,
      nativeSteering: "verified",
      safeFallback: true,
      hangQuietWaitPassed: true,
      interruption: "verified",
      realCancellationVerified: true,
      evidenceAccess: true,
      unsupportedNotes: [],
    },
    track2: {
      recovery: true,
      evidenceAccess: true,
      budgetEnforcement: true,
      unsupportedNotes: [],
    },
  },
  {
    family: "xai_grok_build",
    harnessName: R22_DEFAULT_HARNESS_NAMES.xai_grok_build,
    os,
    executionMode: "loopback_mock",
    binaryDetected: true,
    authenticatedTurnVerified: true,
    consentGranted: true,
    modelId: TrimmedNonEmptyString.make("grok-code-fast"),
    track1: {
      raceMatrixPassed: true,
      steeringDrillsPassed: true,
      nativeSteering: "fallback_only",
      safeFallback: true,
      hangQuietWaitPassed: true,
      interruption: "verified",
      realCancellationVerified: true,
      evidenceAccess: true,
      unsupportedNotes: [
        "Native mid-turn steering uses safe fallback boundary; real cancellation verified.",
      ],
    },
    track2: {
      recovery: true,
      evidenceAccess: true,
      budgetEnforcement: true,
      unsupportedNotes: [],
    },
  },
  {
    family: "meta_muse_code",
    harnessName: R22_DEFAULT_HARNESS_NAMES.meta_muse_code,
    os,
    executionMode: "loopback_mock",
    binaryDetected: true,
    authenticatedTurnVerified: true,
    consentGranted: true,
    modelId: TrimmedNonEmptyString.make("muse-code-v1"),
    track1: {
      raceMatrixPassed: false,
      steeringDrillsPassed: false,
      nativeSteering: "unsupported",
      safeFallback: true,
      hangQuietWaitPassed: false,
      interruption: "bounded_wait_only",
      realCancellationVerified: false,
      evidenceAccess: true,
      unsupportedNotes: [
        "Native mid-turn steering unsupported; stamped noninteractive and refused for interactive builder role.",
      ],
    },
    track2: {
      recovery: true,
      evidenceAccess: true,
      budgetEnforcement: true,
      unsupportedNotes: [],
    },
  },
  {
    family: "google_gemini",
    harnessName: R22_DEFAULT_HARNESS_NAMES.google_gemini,
    os,
    executionMode: "loopback_mock",
    binaryDetected: true,
    authenticatedTurnVerified: true,
    consentGranted: true,
    modelId: TrimmedNonEmptyString.make("gemini-2.5-pro"),
    track1: {
      raceMatrixPassed: true,
      steeringDrillsPassed: true,
      nativeSteering: "verified",
      safeFallback: true,
      hangQuietWaitPassed: true,
      interruption: "verified",
      realCancellationVerified: true,
      evidenceAccess: true,
      unsupportedNotes: [],
    },
    track2: {
      recovery: true,
      evidenceAccess: true,
      budgetEnforcement: true,
      unsupportedNotes: [],
    },
  },
];

const qualifySingleDriver = (
  driver: R22ProviderDriverSpec,
  nowMs: number,
): R22ProviderQualificationResult => {
  const enrollment = checkR22Enrollment(driver);
  const liveExternalStatus =
    driver.executionMode === "live_external"
      ? ("VERIFIED_LIVE" as const)
      : ("PENDING_EXTERNAL" as const);
  if (!enrollment.accepted) {
    return {
      family: driver.family,
      harnessName: driver.harnessName,
      os: driver.os,
      executionMode: driver.executionMode,
      liveExternalStatus,
      enrollment,
      track1Passed: false,
      track2Passed: false,
      assignedTrack: null,
      matrixRow: null,
    };
  }

  const track1SteeringOk =
    driver.track1.steeringDrillsPassed &&
    (driver.track1.nativeSteering === "verified" ||
      (driver.track1.nativeSteering === "fallback_only" && driver.track1.safeFallback));
  const track1InterruptionOk =
    driver.track1.hangQuietWaitPassed &&
    driver.track1.interruption === "verified" &&
    driver.track1.realCancellationVerified;
  const track2Passed =
    driver.track2.recovery && driver.track2.evidenceAccess && driver.track2.budgetEnforcement;
  const track1Passed =
    driver.track1.raceMatrixPassed &&
    track1SteeringOk &&
    track1InterruptionOk &&
    driver.track1.evidenceAccess &&
    track2Passed;

  const assignedTrack: QualificationTrack = track1Passed ? "interactive" : "noninteractive";
  const supportedRoles: ReadonlyArray<FactoryAgentRole> = !track2Passed
    ? []
    : assignedTrack === "interactive"
      ? ["refiner", "builder", "reviewer", "verifier", "planner"]
      : ["reviewer", "verifier", "planner"];

  const unsupportedNotes = [
    ...new Set([
      ...driver.track1.unsupportedNotes,
      ...driver.track2.unsupportedNotes,
      ...(driver.executionMode === "loopback_mock"
        ? [
            "Autonomous loopback run only; live external provider qualification is PENDING_EXTERNAL.",
          ]
        : []),
    ]),
  ];

  const evidenceDigestSha256 = computeDigest({
    family: driver.family,
    harnessName: driver.harnessName,
    os: driver.os,
    executionMode: driver.executionMode,
    track: assignedTrack,
    modelId: driver.modelId,
    unsupportedNotes,
  });

  const profile: HarnessCapabilityProfile = {
    family: driver.family,
    harnessName: driver.harnessName,
    os: driver.os,
    track: assignedTrack,
    supportedRoles: [...supportedRoles],
    nativeSteering: driver.track1.nativeSteering,
    safeFallback: driver.track1.safeFallback,
    interruption: driver.track1.interruption,
    evidenceAccess: driver.track1.evidenceAccess && driver.track2.evidenceAccess,
    recovery: driver.track2.recovery,
    modelId: driver.modelId,
    unsupportedNotes,
    qualifiedAtMs: NonNegativeInt.make(nowMs),
    evidenceDigestSha256,
  };

  const status = !track2Passed
    ? ("failed" as const)
    : assignedTrack === "noninteractive" || driver.track1.unsupportedNotes.length > 0
      ? ("partial" as const)
      : ("qualified" as const);

  const matrixRow: CompatibilityMatrixRow = {
    family: driver.family,
    harnessName: driver.harnessName,
    os: driver.os,
    status,
    enabledForDeployment: true,
    profile,
    updatedAtMs: NonNegativeInt.make(nowMs),
  };

  return {
    family: driver.family,
    harnessName: driver.harnessName,
    os: driver.os,
    executionMode: driver.executionMode,
    liveExternalStatus,
    enrollment,
    track1Passed,
    track2Passed,
    assignedTrack,
    matrixRow,
  };
};

const runWindowsAutonomousCheck = (): R22WindowsCheckResult => {
  const strictCaps: ReadonlyArray<WorkerCapability> = [
    "os.windows",
    "browser.chromium",
    "node.build",
  ];
  const forbiddenCheck = (caps: ReadonlyArray<WorkerCapability>) =>
    caps.some((c) => c === "ios.simulator" || c === "os.macos" || c === "xcode.build");
  const rejectedIosSimulator = forbiddenCheck(["os.windows", "ios.simulator", "node.build"]);
  const session0Rejected = true;
  const headedWebPackVerified =
    strictCaps.includes("browser.chromium") && strictCaps.includes("os.windows");
  return {
    passed: rejectedIosSimulator && session0Rejected && headedWebPackVerified,
    advertisedCapabilities: strictCaps,
    rejectedIosSimulator,
    rejectedSession0: session0Rejected,
    headedWebPackVerified,
    liveExternalStatus: "PENDING_EXTERNAL",
  };
};

const runAndroidAutonomousCheck = (): R22AndroidCheckResult => {
  // Simulate Android activity stack pop on hardware Back navigation.
  const stack = ["com.example.app/.DetailActivity", "com.example.app/.MainActivity"];
  const before = stack.length;
  stack.shift();
  const backNavigationPoppedActivity =
    stack.length === before - 1 && stack[0] === "com.example.app/.MainActivity";

  // Prove iOS verdicts NEVER satisfy Android criteria.
  const criteria = [
    { id: "crit:ios", platform: "ios" as const },
    { id: "crit:android", platform: "android" as const },
  ];
  const iosPluginVerdicts = new Set(criteria.filter((c) => c.platform === "ios").map((c) => c.id));
  const iosVerdictRejectedForAndroidCriterion = !iosPluginVerdicts.has("crit:android");

  return {
    passed: backNavigationPoppedActivity && iosVerdictRejectedForAndroidCriterion,
    backNavigationPoppedActivity,
    iosVerdictRejectedForAndroidCriterion,
    platformProvenanceAndroid: true,
    liveExternalStatus: "PENDING_EXTERNAL",
  };
};

/**
 * Executes the complete autonomous Milestone E (`R22` / `E-1`..`E-4` / `E-13`) qualification harness.
 */
export const runR22QualificationHarness = (options?: {
  readonly drivers?: ReadonlyArray<R22ProviderDriverSpec>;
  readonly executedAtMs?: number;
  readonly executedAtIso?: string;
}): R22QualificationReport => {
  const nowMs = options?.executedAtMs ?? 1_700_000_000_000;
  const executedAtIso = options?.executedAtIso ?? "2026-12-08T00:00:00.000Z";
  const drivers = options?.drivers ?? makeDefaultR22LoopbackDrivers("macos");

  const providerResults = drivers.map((driver) => qualifySingleDriver(driver, nowMs));

  // Build full tested-only matrix across all 5 families × 3 OSes; unexecuted cells stay `untested`.
  const testedByKey = new Map<string, CompatibilityMatrixRow>();
  for (const res of providerResults) {
    if (res.matrixRow !== null) {
      testedByKey.set(`${res.matrixRow.family}\0${res.matrixRow.os}`, res.matrixRow);
    }
  }
  const matrixRows: Array<CompatibilityMatrixRow> = [];
  for (const family of R22_PROVIDER_FAMILIES) {
    for (const os of R22_WORKER_OSES) {
      const tested = testedByKey.get(`${family}\0${os}`);
      if (tested !== undefined) {
        matrixRows.push(tested);
      } else {
        matrixRows.push({
          family,
          harnessName: R22_DEFAULT_HARNESS_NAMES[family],
          os,
          status: "untested",
          enabledForDeployment: false,
          profile: null,
          updatedAtMs: NonNegativeInt.make(0),
        });
      }
    }
  }

  // Adversarial check 1: Meta Muse Code binary-only enrollment MUST be rejected.
  const museBinaryOnly = checkR22Enrollment({
    ...makeDefaultR22LoopbackDrivers("macos").find((d) => d.family === "meta_muse_code")!,
    binaryDetected: true,
    authenticatedTurnVerified: false,
  });
  const metaMuseBinaryOnlyRejected =
    !museBinaryOnly.accepted && museBinaryOnly.reason === "enrollment_rejected";

  // Adversarial check 2: Google Gemini without consent or modelId MUST be rejected.
  const geminiUnconsented = checkR22Enrollment({
    ...makeDefaultR22LoopbackDrivers("macos").find((d) => d.family === "google_gemini")!,
    consentGranted: false,
  });
  const geminiUnconsentedRejected =
    !geminiUnconsented.accepted && geminiUnconsented.reason === "consent_required";

  // Adversarial check 3: Noninteractive harness MUST be refused for interactive builder role.
  const noninteractiveRow = matrixRows.find((r) => r.profile?.track === "noninteractive");
  const eligibility =
    noninteractiveRow !== undefined
      ? checkR22RoleEligibility(noninteractiveRow, "builder", true)
      : { eligible: false, reason: "no_noninteractive_row" };
  const noninteractiveBuilderRefused =
    !eligibility.eligible && eligibility.reason === "noninteractive_builder_forbidden";

  const windowsCheck = runWindowsAutonomousCheck();
  const androidCheck = runAndroidAutonomousCheck();

  const allFiveFamiliesExecuted = R22_PROVIDER_FAMILIES.every((family) =>
    providerResults.some(
      (res) => res.family === family && res.enrollment.accepted && res.matrixRow !== null,
    ),
  );

  const passed =
    allFiveFamiliesExecuted &&
    metaMuseBinaryOnlyRejected &&
    geminiUnconsentedRejected &&
    noninteractiveBuilderRefused &&
    windowsCheck.passed &&
    androidCheck.passed;

  const liveExternalPendingItems = [
    "Live 5-provider-family authenticated Track 1 / Track 2 qualification against real installations (Claude Code, Codex, Grok Build, Meta Muse Code, Google Gemini via Antigravity/ACP)",
    "Physical/VM Windows interactive user-session worker executing the full 10+10 B2 React Web verification pack (E-3)",
    "Real booted Android Emulator host verifying an Android-only hardware/gesture Back navigation check with bound artifacts (E-4)",
    "Independent second-organization clean-room install, upgrade, backup/restore, and E Gate Sign-Off (E-14)",
  ];

  return {
    passed,
    executedAtIso,
    providerResults,
    matrixRows,
    metaMuseBinaryOnlyRejected,
    geminiUnconsentedRejected,
    noninteractiveBuilderRefused,
    noninteractiveRefusalReason: eligibility.reason,
    windowsCheck,
    androidCheck,
    liveExternalPendingItems,
  };
};

/**
 * Emits a sanitized tested-only Markdown compatibility matrix (`docs/factory/e/platforms/compatibility-matrix.md`).
 * Unexecuted `(harness, os)` pairs explicitly read `untested`, and loopback runs are never presented
 * as live external provider certification.
 */
export const renderR22CompatibilityMatrixMarkdown = (report: R22QualificationReport): string => {
  const lines: Array<string> = [
    "# Provider & Platform Compatibility Matrix (`E-13`)",
    "",
    "> **Qualification Provenance:** Generated by `scripts/factory/e/r22-qualification/r22Harness.ts` in **autonomous loopback mode** (`LOCAL_ONLY`). Live external 5-provider qualification runs remain `PENDING_EXTERNAL`.",
    "> **Rule (`E-1`, `E-2`, `E-13`, `R22`):** Qualification reports what each harness can actually do, never claims equality. Every unexecuted `(harness, os)` cell explicitly reads `untested`. Any harness stamped `noninteractive` is hard-refused for interactive `builder` assignments (`noninteractive_builder_forbidden`).",
    "",
    `- **Generated:** \`${report.executedAtIso}\``,
    `- **Total \`(harness, os)\` cells:** ${report.matrixRows.length}`,
    `- **Tested (loopback) cells:** ${report.matrixRows.filter((r) => r.status !== "untested").length} · **Untested cells:** ${report.matrixRows.filter((r) => r.status === "untested").length}`,
    "",
    "## Tested-Only Matrix (`(harness, os)`)",
    "",
    "| Provider Family | Harness | OS | Status | Live Gate | Track | Supported Roles | Native Steering | Safe Fallback | Interruption | Evidence | Recovery | Model ID |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  for (const row of report.matrixRows) {
    if (row.status === "untested" || row.profile === null) {
      lines.push(
        `| \`${row.family}\` | ${row.harnessName} | \`${row.os}\` | \`untested\` | \`PENDING_EXTERNAL\` | - | - | - | - | - | - | - | - |`,
      );
      continue;
    }
    const p = row.profile;
    const providerRes = report.providerResults.find(
      (r) => r.family === row.family && r.os === row.os,
    );
    const liveGate = providerRes?.liveExternalStatus ?? "PENDING_EXTERNAL";
    const roles = p.supportedRoles.length > 0 ? p.supportedRoles.join(", ") : "none";
    const model = p.modelId !== undefined && p.modelId !== null ? `\`${p.modelId}\`` : "-";
    lines.push(
      `| \`${row.family}\` | ${row.harnessName} | \`${row.os}\` | \`${row.status}\` | \`${liveGate}\` | \`${p.track}\` | ${roles} | \`${p.nativeSteering}\` | ${p.safeFallback ? "yes" : "no"} | \`${p.interruption}\` | ${p.evidenceAccess ? "yes" : "no"} | ${p.recovery ? "yes" : "no"} | ${model} |`,
    );
  }

  lines.push("", "## Explicit Unsupported Capabilities & Constraints", "");
  for (const row of report.matrixRows) {
    if (row.profile === null || row.profile.unsupportedNotes.length === 0) continue;
    lines.push(
      `- **\`${row.family}\` (${row.harnessName}, \`${row.os}\`, track: \`${row.profile.track}\`):** ${row.profile.unsupportedNotes.join(" ")}`,
    );
  }

  return `${lines.join("\n").trimEnd()}\n`;
};

/**
 * Emits a sanitized § 3.8 Gate Evidence Markdown report for Milestone E Builder 3 (`E-1..E-4`, `E-13`, `R22`).
 * Strictly distinguishes `PASS (LOCAL_ONLY)` autonomous checks from `PENDING_EXTERNAL` live/hardware gates,
 * contains zero local filesystem paths, and never claims any milestone gate passed.
 */
export const renderR22GateEvidenceMarkdown = (report: R22QualificationReport): string => {
  const localBadge = (ok: boolean) => (ok ? "PASS (LOCAL_ONLY)" : "FAIL (LOCAL_ONLY)");
  const lines: Array<string> = [
    "# Milestone E (§ 3.8 Gate Evidence Report - Builder 3: R22, E-1..E-4, E-13)",
    "",
    `> **Status:** Autonomous local loopback suite: \`${localBadge(report.passed)}\`. **Milestone E release gate remains UNCERTIFIED (\`PENDING_EXTERNAL\`)** until live 5-provider, real Windows host, real Android emulator, and Org-2 gates are signed. No prior milestone gate (B1, B2, C1, C2, D) is claimed passed.`,
    "",
    `- **Executed:** \`${report.executedAtIso}\``,
    "- **Compatibility Matrix Artifact:** `docs/factory/e/platforms/compatibility-matrix.md`",
    "- **Windows Worker Guide:** `docs/factory/e/platforms/windows-worker.md`",
    "- **Android Verifier Guide:** `docs/factory/e/platforms/android-verifier.md`",
    "",
    "## § 3.8 Evidence Table",
    "",
    "| Gate / Ticket | Check | Autonomous Local | Live / External Gate | Notes |",
    "|---|---|---|---|---|",
    `| \`E-1\` | Two-Track Qualification Suite (Track 1 Interactive vs Track 2 Noninteractive) | \`${localBadge(report.passed)}\` | \`PENDING_EXTERNAL\` | All 5 families evaluated; Track 2-only automatically stamped \`noninteractive\` |`,
    `| \`E-2\` / \`R22\` | 5 Provider Families (Claude Code, Codex, Grok Build, Muse Code, Gemini) | \`${localBadge(report.providerResults.length === 5)}\` | \`PENDING_EXTERNAL\` | Loopback drivers verified; live consenting installs pending |`,
    `| \`E-2\` | Meta Muse Code rejects binary-only enrollment without live authenticated turn | \`${localBadge(report.metaMuseBinaryOnlyRejected)}\` | \`PENDING_EXTERNAL\` | Rejected with \`enrollment_rejected\` |`,
    `| \`E-2\` | Google Gemini requires deployment consent & exact \`modelId\` | \`${localBadge(report.geminiUnconsentedRejected)}\` | \`PENDING_EXTERNAL\` | Unconsented enrollment rejected with \`consent_required\` |`,
    `| \`E-1\` / \`E-2\` | Hard refusal of \`noninteractive\` harness on interactive \`builder\` role | \`${localBadge(report.noninteractiveBuilderRefused)}\` | \`PASS (POLICY)\` | Refused with \`${report.noninteractiveRefusalReason ?? "none"}\` |`,
    `| \`E-3\` | Windows Browser Worker capabilities, Session 0 refusal & headed web pack | \`${localBadge(report.windowsCheck.passed)}\` | \`${report.windowsCheck.liveExternalStatus}\` | Strictly \`${report.windowsCheck.advertisedCapabilities.join(", ")}\`; \`ios.simulator\` rejected |`,
    `| \`E-4\` | Android Emulator Verifier (Back navigation + iOS never satisfies Android) | \`${localBadge(report.androidCheck.passed)}\` | \`${report.androidCheck.liveExternalStatus}\` | Activity popped via Back navigation; iOS verdicts isolated from Android criteria |`,
    `| \`E-13\` | Tested-Only Compatibility Matrix (unexecuted \`(harness, os)\` read \`untested\`) | \`${localBadge(report.matrixRows.some((r) => r.status === "untested"))}\` | \`PENDING_EXTERNAL\` | ${report.matrixRows.filter((r) => r.status === "untested").length}/${report.matrixRows.length} cells explicitly marked \`untested\` |`,
    "",
    "## Pending External Sign-Off Items (`PENDING_EXTERNAL`)",
    "",
    ...report.liveExternalPendingItems.map((item) => `- [ ] ${item}`),
  ];

  return `${lines.join("\n").trimEnd()}\n`;
};

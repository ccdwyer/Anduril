import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import type {
  FactoryAgentRole,
  InterruptionCapability,
  NativeSteeringCapability,
  ProviderFamily,
} from "@t3tools/contracts/factoryProviders";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ProviderAdapterError extends Schema.TaggedError<ProviderAdapterError>()(
  "ProviderAdapterError",
  {
    reason: Schema.Literals([
      "enrollment_rejected",
      "consent_required",
      "missing_model_id",
      "auth_failed",
      "probe_failed",
    ]),
    family: Schema.String,
    message: Schema.String,
  },
) {}

/**
 * Execution provenance for qualification probes:
 * - `"loopback_mock"`: deterministic local qualification driver used in autonomous Wave 1/2 suites.
 * - `"live_external"`: real authenticated provider installation in a consenting deployment (required for R22 sign-off).
 */
export type QualificationExecutionMode = "loopback_mock" | "live_external";

type TrimmedNonEmptyStringValue = typeof TrimmedNonEmptyString.Type;

export interface ProviderEnrollmentResult {
  readonly enrolled: boolean;
  readonly binaryDetected: boolean;
  readonly authenticatedTurnVerified: boolean;
  readonly consentGranted: boolean;
  readonly modelId: TrimmedNonEmptyStringValue | null;
  readonly authMethod: string;
  readonly detail: string;
}

export interface Track1ProbeResult {
  readonly raceMatrixPassed: boolean;
  readonly steeringDrillsPassed: boolean;
  readonly nativeSteering: NativeSteeringCapability;
  readonly safeFallback: boolean;
  readonly hangQuietWaitPassed: boolean;
  readonly interruption: InterruptionCapability;
  readonly realCancellationVerified: boolean;
  readonly evidenceAccess: boolean;
  readonly structuredRepliesVerified: boolean;
  readonly approvalsVerified: boolean;
  readonly sandboxHandoffVerified: boolean;
  readonly unsupportedNotes: ReadonlyArray<string>;
}

export interface Track2ProbeResult {
  readonly recovery: boolean;
  readonly evidenceAccess: boolean;
  readonly budgetEnforcement: boolean;
  readonly unsupportedNotes: ReadonlyArray<string>;
}

export interface ProviderAdapterSpec {
  readonly family: ProviderFamily;
  readonly harnessName: TrimmedNonEmptyStringValue;
  readonly upstreamAdapterRef: string;
  readonly executionMode: QualificationExecutionMode;
  readonly requiredCapabilitiesSummary: ReadonlyArray<string>;
  readonly candidateInteractiveRoles: ReadonlyArray<FactoryAgentRole>;
  readonly candidateNoninteractiveRoles: ReadonlyArray<FactoryAgentRole>;
  readonly verifyEnrollment: (
    os: WorkerOs,
  ) => Effect.Effect<ProviderEnrollmentResult, ProviderAdapterError>;
  readonly probeTrack1Interactive: (
    os: WorkerOs,
  ) => Effect.Effect<Track1ProbeResult, ProviderAdapterError>;
  readonly probeTrack2Noninteractive: (
    os: WorkerOs,
  ) => Effect.Effect<Track2ProbeResult, ProviderAdapterError>;
}

export interface LoopbackProviderConfig {
  readonly binaryDetected?: boolean;
  readonly authenticatedTurnVerified?: boolean;
  readonly consentGranted?: boolean;
  readonly modelId?: string | null;
  readonly track1Overrides?: Partial<Track1ProbeResult>;
  readonly track2Overrides?: Partial<Track2ProbeResult>;
}

/**
 * Enforces family-specific enrollment invariants (E-2 / R22):
 * - `meta_muse_code`: binary detection alone MUST be rejected without an authenticated live turn.
 * - `google_gemini`: requires explicit deployment consent and a recorded non-empty `modelId`.
 * - `xai_grok_build`: requires installed-instance auth verification.
 */
export const validateProviderEnrollment = Effect.fn("ProviderAdapters.validateProviderEnrollment")(
  function* (family: ProviderFamily, result: ProviderEnrollmentResult) {
    if (!result.consentGranted) {
      return yield* new ProviderAdapterError({
        reason: "consent_required",
        family,
        message: `Provider family "${family}" cannot be enrolled without explicit deployment consent.`,
      });
    }

    if (family === "meta_muse_code") {
      if (!result.authenticatedTurnVerified) {
        return yield* new ProviderAdapterError({
          reason: "enrollment_rejected",
          family,
          message: result.binaryDetected
            ? "Meta Muse Code binary detection alone is insufficient for enrollment; an authenticated live turn is strictly required."
            : "Meta Muse Code enrollment rejected: no authenticated live turn verified.",
        });
      }
    }

    if (family === "google_gemini") {
      if (result.modelId === null || result.modelId.trim().length === 0) {
        return yield* new ProviderAdapterError({
          reason: "missing_model_id",
          family,
          message:
            "Google Gemini qualification must record the exact modelId available to the consenting Antigravity / ACP installation.",
        });
      }
    }

    if (!result.enrolled || !result.authenticatedTurnVerified) {
      return yield* new ProviderAdapterError({
        reason: "auth_failed",
        family,
        message: `Enrollment authentication failed for "${family}": ${result.detail}`,
      });
    }

    return result;
  },
);

const makeVerifiedTrack1Defaults = (overrides?: Partial<Track1ProbeResult>): Track1ProbeResult => ({
  raceMatrixPassed: true,
  steeringDrillsPassed: true,
  nativeSteering: "verified",
  safeFallback: true,
  hangQuietWaitPassed: true,
  interruption: "verified",
  realCancellationVerified: true,
  evidenceAccess: true,
  structuredRepliesVerified: true,
  approvalsVerified: true,
  sandboxHandoffVerified: true,
  unsupportedNotes: [],
  ...overrides,
});

const makeVerifiedTrack2Defaults = (overrides?: Partial<Track2ProbeResult>): Track2ProbeResult => ({
  recovery: true,
  evidenceAccess: true,
  budgetEnforcement: true,
  unsupportedNotes: [],
  ...overrides,
});

const INTERACTIVE_ROLES: ReadonlyArray<FactoryAgentRole> = [
  "refiner",
  "builder",
  "reviewer",
  "verifier",
  "planner",
];

/** Noninteractive harnesses are strictly excluded from interactive `builder` role assignments. */
const NONINTERACTIVE_ROLES: ReadonlyArray<FactoryAgentRole> = ["reviewer", "verifier", "planner"];

/** 1. Anthropic Claude Code adapter (`anthropic_claude_code`). */
export const makeAnthropicClaudeCodeAdapter = (
  config?: LoopbackProviderConfig,
): ProviderAdapterSpec => ({
  family: "anthropic_claude_code",
  harnessName: TrimmedNonEmptyString.make("Claude Code"),
  upstreamAdapterRef: "apps/server/src/provider/Drivers/ClaudeProvider.ts",
  // R2-S3-24: Loopback adapters ALWAYS report "loopback_mock" derived from the adapter itself (never caller-settable).
  executionMode: "loopback_mock" as const,
  requiredCapabilitiesSummary: [
    "structured replies",
    "native steering",
    "interrupt",
    "approvals",
    "effort",
  ],
  candidateInteractiveRoles: INTERACTIVE_ROLES,
  candidateNoninteractiveRoles: NONINTERACTIVE_ROLES,
  verifyEnrollment: (os) =>
    validateProviderEnrollment("anthropic_claude_code", {
      enrolled: true,
      binaryDetected: config?.binaryDetected ?? true,
      authenticatedTurnVerified: config?.authenticatedTurnVerified ?? true,
      consentGranted: config?.consentGranted ?? true,
      modelId:
        config?.modelId !== undefined
          ? config.modelId !== null
            ? TrimmedNonEmptyString.make(config.modelId)
            : null
          : TrimmedNonEmptyString.make("claude-sonnet-4-6"),
      authMethod: "claude-cli-session",
      detail: `Anthropic Claude Code authenticated session verified on ${os}.`,
    }),
  probeTrack1Interactive: () => Effect.succeed(makeVerifiedTrack1Defaults(config?.track1Overrides)),
  probeTrack2Noninteractive: () =>
    Effect.succeed(makeVerifiedTrack2Defaults(config?.track2Overrides)),
});

/** 2. OpenAI Codex adapter (`openai_codex`). */
export const makeOpenAiCodexAdapter = (config?: LoopbackProviderConfig): ProviderAdapterSpec => ({
  family: "openai_codex",
  harnessName: TrimmedNonEmptyString.make("Codex"),
  upstreamAdapterRef: "apps/server/src/provider/Drivers/CodexProvider.ts",
  // R2-S3-24: Loopback adapters ALWAYS report "loopback_mock" derived from the adapter itself (never caller-settable).
  executionMode: "loopback_mock" as const,
  requiredCapabilitiesSummary: [
    "builder-to-verifier handoff",
    "sandbox policy",
    "resumption",
    "native steering",
  ],
  candidateInteractiveRoles: INTERACTIVE_ROLES,
  candidateNoninteractiveRoles: NONINTERACTIVE_ROLES,
  verifyEnrollment: (os) =>
    validateProviderEnrollment("openai_codex", {
      enrolled: true,
      binaryDetected: config?.binaryDetected ?? true,
      authenticatedTurnVerified: config?.authenticatedTurnVerified ?? true,
      consentGranted: config?.consentGranted ?? true,
      modelId:
        config?.modelId !== undefined
          ? config.modelId !== null
            ? TrimmedNonEmptyString.make(config.modelId)
            : null
          : TrimmedNonEmptyString.make("gpt-5.4"),
      authMethod: "codex-app-server-session",
      detail: `OpenAI Codex authenticated session verified on ${os}.`,
    }),
  probeTrack1Interactive: () => Effect.succeed(makeVerifiedTrack1Defaults(config?.track1Overrides)),
  probeTrack2Noninteractive: () =>
    Effect.succeed(makeVerifiedTrack2Defaults(config?.track2Overrides)),
});

/** 3. SpaceXSI / Grok Build adapter (`xai_grok_build`). */
export const makeXaiGrokBuildAdapter = (config?: LoopbackProviderConfig): ProviderAdapterSpec => ({
  family: "xai_grok_build",
  harnessName: TrimmedNonEmptyString.make("Grok Build"),
  upstreamAdapterRef: "packages/provider-acp-registry (xai-grok-build profile)",
  // R2-S3-24: Loopback adapters ALWAYS report "loopback_mock" derived from the adapter itself (never caller-settable).
  executionMode: "loopback_mock" as const,
  requiredCapabilitiesSummary: [
    "installed-instance auth",
    "real cancellation behavior",
    "explicit capability reporting",
  ],
  candidateInteractiveRoles: INTERACTIVE_ROLES,
  candidateNoninteractiveRoles: NONINTERACTIVE_ROLES,
  verifyEnrollment: (os) =>
    validateProviderEnrollment("xai_grok_build", {
      enrolled: true,
      binaryDetected: config?.binaryDetected ?? true,
      authenticatedTurnVerified: config?.authenticatedTurnVerified ?? true,
      consentGranted: config?.consentGranted ?? true,
      modelId:
        config?.modelId !== undefined
          ? config.modelId !== null
            ? TrimmedNonEmptyString.make(config.modelId)
            : null
          : TrimmedNonEmptyString.make("grok-code-fast"),
      authMethod: "installed-instance-auth",
      detail: `SpaceXSI / Grok Build installed-instance auth verified on ${os}.`,
    }),
  probeTrack1Interactive: () =>
    Effect.succeed(
      makeVerifiedTrack1Defaults({
        nativeSteering: "fallback_only",
        interruption: "verified",
        realCancellationVerified: true,
        unsupportedNotes: [
          "Native mid-turn steering uses safe fallback boundary; real cancellation verified.",
        ],
        ...config?.track1Overrides,
      }),
    ),
  probeTrack2Noninteractive: () =>
    Effect.succeed(makeVerifiedTrack2Defaults(config?.track2Overrides)),
});

/**
 * 4. Meta / Facebook Muse Code adapter (`meta_muse_code`).
 * Enforces that binary detection alone is rejected; an authenticated live turn is strictly required.
 */
export const makeMetaMuseCodeAdapter = (config?: LoopbackProviderConfig): ProviderAdapterSpec => ({
  family: "meta_muse_code",
  harnessName: TrimmedNonEmptyString.make("Muse Code"),
  upstreamAdapterRef: "packages/provider-muse (Muse Code ACP profile)",
  // R2-S3-24: Loopback adapters ALWAYS report "loopback_mock" derived from the adapter itself (never caller-settable).
  executionMode: "loopback_mock" as const,
  requiredCapabilitiesSummary: [
    "authenticated live turn during enrollment (binary-only rejected)",
    "explicit track & capability reporting",
  ],
  candidateInteractiveRoles: INTERACTIVE_ROLES,
  candidateNoninteractiveRoles: NONINTERACTIVE_ROLES,
  verifyEnrollment: (os) =>
    validateProviderEnrollment("meta_muse_code", {
      enrolled: (config?.authenticatedTurnVerified ?? true) && (config?.binaryDetected ?? true),
      binaryDetected: config?.binaryDetected ?? true,
      authenticatedTurnVerified: config?.authenticatedTurnVerified ?? true,
      consentGranted: config?.consentGranted ?? true,
      modelId:
        config?.modelId !== undefined
          ? config.modelId !== null
            ? TrimmedNonEmptyString.make(config.modelId)
            : null
          : TrimmedNonEmptyString.make("muse-code-v1"),
      authMethod: "authenticated-live-turn",
      detail: `Meta Muse Code authenticated live turn checked on ${os}.`,
    }),
  probeTrack1Interactive: () =>
    Effect.succeed(
      makeVerifiedTrack1Defaults({
        raceMatrixPassed: false,
        steeringDrillsPassed: false,
        nativeSteering: "unsupported",
        safeFallback: true,
        hangQuietWaitPassed: false,
        interruption: "bounded_wait_only",
        realCancellationVerified: false,
        unsupportedNotes: [
          "Native mid-turn steering unsupported; falls back to bounded-wait noninteractive track.",
          "Mid-turn cancellation unsupported during Track 1 race matrix.",
        ],
        ...config?.track1Overrides,
      }),
    ),
  probeTrack2Noninteractive: () =>
    Effect.succeed(makeVerifiedTrack2Defaults(config?.track2Overrides)),
});

/**
 * 5. Google Gemini adapter (`google_gemini`) via Google Antigravity or compatible ACP harness.
 * Records the exact model ID available to the consenting independent installation.
 */
export const makeGoogleGeminiAdapter = (config?: LoopbackProviderConfig): ProviderAdapterSpec => ({
  family: "google_gemini",
  harnessName: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
  upstreamAdapterRef: "apps/server/src/provider/Drivers/AntigravityProvider.ts",
  // R2-S3-24: Loopback adapters ALWAYS report "loopback_mock" derived from the adapter itself (never caller-settable).
  executionMode: "loopback_mock" as const,
  requiredCapabilitiesSummary: [
    "consenting deployment opt-in",
    "exact modelId recorded from installation",
    "Antigravity or compatible ACP harness",
  ],
  candidateInteractiveRoles: INTERACTIVE_ROLES,
  candidateNoninteractiveRoles: NONINTERACTIVE_ROLES,
  verifyEnrollment: (os) =>
    validateProviderEnrollment("google_gemini", {
      enrolled: true,
      binaryDetected: config?.binaryDetected ?? true,
      authenticatedTurnVerified: config?.authenticatedTurnVerified ?? true,
      consentGranted: config?.consentGranted ?? true,
      modelId:
        config?.modelId !== undefined
          ? config.modelId !== null
            ? TrimmedNonEmptyString.make(config.modelId)
            : null
          : TrimmedNonEmptyString.make("gemini-2.5-pro"),
      authMethod: "antigravity-acp-consented-session",
      detail: `Google Gemini via Antigravity / ACP verified on ${os}.`,
    }),
  probeTrack1Interactive: () => Effect.succeed(makeVerifiedTrack1Defaults(config?.track1Overrides)),
  probeTrack2Noninteractive: () =>
    Effect.succeed(makeVerifiedTrack2Defaults(config?.track2Overrides)),
});

/** Builds the complete registry of all 5 required R22 provider family qualification adapters. */
export const makeDefaultProviderAdapters = (
  overrides?: Partial<Record<ProviderFamily, LoopbackProviderConfig>>,
): Readonly<Record<ProviderFamily, ProviderAdapterSpec>> => ({
  anthropic_claude_code: makeAnthropicClaudeCodeAdapter(overrides?.anthropic_claude_code),
  openai_codex: makeOpenAiCodexAdapter(overrides?.openai_codex),
  xai_grok_build: makeXaiGrokBuildAdapter(overrides?.xai_grok_build),
  meta_muse_code: makeMetaMuseCodeAdapter(overrides?.meta_muse_code),
  google_gemini: makeGoogleGeminiAdapter(overrides?.google_gemini),
});

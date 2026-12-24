// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 evidence digests for qualification profiles.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import type {
  CompatibilityMatrixRow,
  FactoryAgentRole,
  HarnessCapabilityProfile,
  ProviderFamily,
  QualificationTrack,
} from "@t3tools/contracts/factoryProviders";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  HarnessCapabilityPolicyPort,
  type HarnessCapabilityPolicyPortError,
} from "./HarnessCapabilityPolicyPort.ts";
import {
  validateProviderEnrollment,
  type ProviderAdapterError,
  type ProviderAdapterSpec,
  type ProviderEnrollmentResult,
  type QualificationExecutionMode,
  type Track1ProbeResult,
  type Track2ProbeResult,
} from "./ProviderAdapters.ts";

export class QualificationRunnerError extends Schema.TaggedError<QualificationRunnerError>()(
  "QualificationRunnerError",
  {
    reason: Schema.Literals([
      "enrollment_rejected",
      "consent_required",
      "missing_model_id",
      "auth_failed",
      "probe_failed",
      "policy_store_error",
    ]),
    family: Schema.String,
    os: Schema.String,
    message: Schema.String,
  },
) {}

export interface QualificationCheckOutcome {
  readonly track: QualificationTrack;
  readonly checkId: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface RunQualificationInput {
  readonly adapter: ProviderAdapterSpec;
  readonly os: WorkerOs;
  /** Persist the resulting profile into `HarnessCapabilityPolicyPort` if provided in context (default: `true`). */
  readonly persistToPolicy?: boolean;
  /** Initial deployment-enabled flag if persisting. */
  readonly enabledForDeployment?: boolean;
}

export interface QualificationRunReport {
  readonly family: ProviderFamily;
  readonly harnessName: string;
  readonly os: WorkerOs;
  readonly executionMode: QualificationExecutionMode;
  readonly enrollment: ProviderEnrollmentResult;
  readonly track1Passed: boolean;
  readonly track2Passed: boolean;
  readonly assignedTrack: QualificationTrack;
  readonly checks: ReadonlyArray<QualificationCheckOutcome>;
  readonly profile: HarnessCapabilityProfile;
  readonly matrixRow: CompatibilityMatrixRow | null;
}

const EvidenceDigestPayload = Schema.Struct({
  family: Schema.String,
  harnessName: Schema.String,
  os: Schema.String,
  executionMode: Schema.String,
  track: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  supportedRoles: Schema.Array(Schema.String),
  checks: Schema.Array(
    Schema.Struct({
      track: Schema.String,
      checkId: Schema.String,
      passed: Schema.Boolean,
      detail: Schema.String,
    }),
  ),
  unsupportedNotes: Schema.Array(Schema.String),
});
const encodeDigestPayload = Schema.encodeSync(Schema.fromJsonString(EvidenceDigestPayload));

const computeEvidenceDigest = (payload: typeof EvidenceDigestPayload.Type): Sha256Hex =>
  Sha256Hex.make(
    NodeCrypto.createHash("sha256").update(encodeDigestPayload(payload), "utf8").digest("hex"),
  );

const mapAdapterError =
  (os: WorkerOs) =>
  (err: ProviderAdapterError): QualificationRunnerError =>
    new QualificationRunnerError({
      reason: err.reason,
      family: err.family,
      os,
      message: err.message,
    });

const mapPolicyError =
  (family: ProviderFamily, os: WorkerOs) =>
  (err: HarnessCapabilityPolicyPortError): QualificationRunnerError =>
    new QualificationRunnerError({
      reason: "policy_store_error",
      family,
      os,
      message: err.message,
    });

/**
 * Deterministic Track 1 (Interactive) vs Track 2 (Noninteractive) scoring (`E-1` / `E-2` / `R22`).
 * Track 2-only harnesses are stamped `noninteractive`, exclude `builder`, and record unsupported notes.
 */
export const evaluateQualificationProbes = (input: {
  readonly adapter: ProviderAdapterSpec;
  readonly os: WorkerOs;
  readonly enrollment: ProviderEnrollmentResult;
  readonly track1: Track1ProbeResult;
  readonly track2: Track2ProbeResult;
  readonly qualifiedAtMs: number;
}): {
  readonly track1Passed: boolean;
  readonly track2Passed: boolean;
  readonly assignedTrack: QualificationTrack;
  readonly checks: ReadonlyArray<QualificationCheckOutcome>;
  readonly profile: HarnessCapabilityProfile;
} => {
  const { adapter, os, enrollment, track1, track2, qualifiedAtMs } = input;

  const track1SteeringOk =
    track1.steeringDrillsPassed &&
    (track1.nativeSteering === "verified" ||
      (track1.nativeSteering === "fallback_only" && track1.safeFallback));
  const track1InterruptionOk =
    track1.hangQuietWaitPassed &&
    track1.interruption === "verified" &&
    track1.realCancellationVerified;
  const track1EvidenceOk = track1.evidenceAccess;

  const track2Passed = track2.recovery && track2.evidenceAccess && track2.budgetEnforcement;
  const track1Passed =
    track1.raceMatrixPassed &&
    track1SteeringOk &&
    track1InterruptionOk &&
    track1EvidenceOk &&
    track2Passed;

  const checks: ReadonlyArray<QualificationCheckOutcome> = [
    {
      track: "interactive",
      checkId: "track1.race_matrix",
      passed: track1.raceMatrixPassed,
      detail: track1.raceMatrixPassed
        ? "B1 R12 steering race matrix passed."
        : "B1 R12 steering race matrix failed.",
    },
    {
      track: "interactive",
      checkId: "track1.steering_drills",
      passed: track1SteeringOk,
      detail: `nativeSteering=${track1.nativeSteering}, safeFallback=${String(track1.safeFallback)}`,
    },
    {
      track: "interactive",
      checkId: "track1.hang_quiet_wait",
      passed: track1InterruptionOk,
      detail: `interruption=${track1.interruption}, realCancellation=${String(track1.realCancellationVerified)}`,
    },
    {
      track: "interactive",
      checkId: "track1.evidence_access",
      passed: track1EvidenceOk,
      detail: track1EvidenceOk
        ? "Interactive verification evidence access verified."
        : "Interactive verification evidence access failed.",
    },
    {
      track: "noninteractive",
      checkId: "track2.recovery",
      passed: track2.recovery,
      detail: track2.recovery
        ? "Crash/restart recovery verified."
        : "Crash/restart recovery failed.",
    },
    {
      track: "noninteractive",
      checkId: "track2.evidence_access",
      passed: track2.evidenceAccess,
      detail: track2.evidenceAccess
        ? "Noninteractive evidence access verified."
        : "Noninteractive evidence access failed.",
    },
    {
      track: "noninteractive",
      checkId: "track2.budget_enforcement",
      passed: track2.budgetEnforcement,
      detail: track2.budgetEnforcement
        ? "Budget cap enforcement verified."
        : "Budget cap enforcement failed.",
    },
  ];

  // Harnesses failing Track 1 but passing Track 2 are automatically stamped `noninteractive`.
  const assignedTrack: QualificationTrack = track1Passed ? "interactive" : "noninteractive";

  const unsupportedNotes: Array<string> = [...track1.unsupportedNotes, ...track2.unsupportedNotes];
  if (!track1Passed) {
    if (!track1.raceMatrixPassed) {
      unsupportedNotes.push("Track 1 race matrix failed; disqualified from interactive builder.");
    }
    if (!track1EvidenceOk) {
      unsupportedNotes.push("Track 1 interactive evidence access failed.");
    }
    if (!track1SteeringOk) {
      unsupportedNotes.push(
        `Track 1 steering unsupported (nativeSteering=${track1.nativeSteering}, safeFallback=${String(track1.safeFallback)}).`,
      );
    }
    if (!track1InterruptionOk) {
      unsupportedNotes.push(
        `Track 1 hang/quiet-wait interruption unsupported (interruption=${track1.interruption}, realCancellation=${String(track1.realCancellationVerified)}).`,
      );
    }
  }
  if (!track2.recovery) {
    unsupportedNotes.push("Track 2 recovery failed.");
  }
  if (!track2.evidenceAccess) {
    unsupportedNotes.push("Track 2 evidence access failed.");
  }
  if (!track2.budgetEnforcement) {
    unsupportedNotes.push("Track 2 budget enforcement failed.");
  }

  const dedupedUnsupportedNotes = [...new Set(unsupportedNotes)];

  const supportedRoles: ReadonlyArray<FactoryAgentRole> = !track2Passed
    ? []
    : assignedTrack === "interactive"
      ? [...adapter.candidateInteractiveRoles]
      : adapter.candidateNoninteractiveRoles.filter((role) => role !== "builder");

  const evidenceDigestSha256 = computeEvidenceDigest({
    family: adapter.family,
    harnessName: adapter.harnessName,
    os,
    executionMode: adapter.executionMode,
    track: assignedTrack,
    modelId: enrollment.modelId,
    supportedRoles,
    checks: checks.map((c) => ({
      track: c.track,
      checkId: c.checkId,
      passed: c.passed,
      detail: c.detail,
    })),
    unsupportedNotes: dedupedUnsupportedNotes,
  });

  const profile: HarnessCapabilityProfile = {
    family: adapter.family,
    harnessName: adapter.harnessName,
    os,
    track: assignedTrack,
    supportedRoles: [...supportedRoles],
    nativeSteering: track1.nativeSteering,
    safeFallback: track1.safeFallback,
    interruption: track1.interruption,
    // S3-28: Noninteractive Track-2 harnesses must reflect Track-2 evidence access so they classify as `partial` instead of `failed`.
    evidenceAccess:
      assignedTrack === "interactive"
        ? track1.evidenceAccess && track2.evidenceAccess
        : track2.evidenceAccess,
    recovery: track2.recovery,
    ...(enrollment.modelId !== null ? { modelId: enrollment.modelId } : { modelId: null }),
    unsupportedNotes: dedupedUnsupportedNotes,
    qualifiedAtMs: NonNegativeInt.make(qualifiedAtMs),
    evidenceDigestSha256,
  };

  return {
    track1Passed,
    track2Passed,
    assignedTrack,
    checks,
    profile,
  };
};

/**
 * Milestone E (`E-1` / `E-2` / `R22`) Two-Track Harness Qualification Runner.
 * Runs Track 1 (Interactive) and Track 2 (Noninteractive) probes, stamps Track 2-only harnesses as
 * `noninteractive`, records explicit unsupported capabilities, and optionally persists results into
 * `HarnessCapabilityPolicyPort`.
 */
export class QualificationRunner extends Context.Service<
  QualificationRunner,
  {
    readonly qualify: (
      input: RunQualificationInput,
    ) => Effect.Effect<QualificationRunReport, QualificationRunnerError>;
    readonly qualifyAll: (input: {
      readonly adapters: ReadonlyArray<ProviderAdapterSpec>;
      readonly os: WorkerOs;
      readonly persistToPolicy?: boolean;
      readonly enabledForDeployment?: boolean;
    }) => Effect.Effect<ReadonlyArray<QualificationRunReport>, QualificationRunnerError>;
  }
>()("t3/factory/providers/QualificationRunner") {}

const make = Effect.gen(function* () {
  const constructedPolicy = yield* Effect.serviceOption(HarnessCapabilityPolicyPort);

  const resolvePolicy = () =>
    Effect.serviceOption(HarnessCapabilityPolicyPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedPolicy)),
    );

  const qualify = Effect.fn("QualificationRunner.qualify")(function* (
    input: RunQualificationInput,
  ) {
    const { adapter, os } = input;
    const enrollment = yield* adapter.verifyEnrollment(os).pipe(
      Effect.flatMap((result) => validateProviderEnrollment(adapter.family, result)),
      Effect.mapError(mapAdapterError(os)),
    );
    if (!enrollment.modelId?.trim()) {
      return yield* new QualificationRunnerError({
        reason: "missing_model_id",
        family: adapter.family,
        os,
        message: "Select an exact model before running qualification probes.",
      });
    }
    const track1 = yield* adapter
      .probeTrack1Interactive(os)
      .pipe(Effect.mapError(mapAdapterError(os)));
    const track2 = yield* adapter
      .probeTrack2Noninteractive(os)
      .pipe(Effect.mapError(mapAdapterError(os)));
    const qualifiedAtMs = yield* Clock.currentTimeMillis;

    const evaluated = evaluateQualificationProbes({
      adapter,
      os,
      enrollment,
      track1,
      track2,
      qualifiedAtMs,
    });

    let matrixRow: CompatibilityMatrixRow | null = null;
    if (input.persistToPolicy !== false) {
      const policyOpt = yield* resolvePolicy();
      if (Option.isSome(policyOpt)) {
        matrixRow = yield* policyOpt.value
          .recordQualificationResult(evaluated.profile, {
            ...(input.enabledForDeployment !== undefined
              ? { enabledForDeployment: input.enabledForDeployment }
              : {}),
            updatedAtMs: qualifiedAtMs,
            executionMode: adapter.executionMode,
          })
          .pipe(Effect.mapError(mapPolicyError(adapter.family, os)));
      }
    }

    return {
      family: adapter.family,
      harnessName: adapter.harnessName,
      os,
      executionMode: adapter.executionMode,
      enrollment,
      track1Passed: evaluated.track1Passed,
      track2Passed: evaluated.track2Passed,
      assignedTrack: evaluated.assignedTrack,
      checks: evaluated.checks,
      profile: evaluated.profile,
      matrixRow,
    } satisfies QualificationRunReport;
  });

  const qualifyAll = Effect.fn("QualificationRunner.qualifyAll")(function* (input: {
    readonly adapters: ReadonlyArray<ProviderAdapterSpec>;
    readonly os: WorkerOs;
    readonly persistToPolicy?: boolean;
    readonly enabledForDeployment?: boolean;
  }) {
    const reports: Array<QualificationRunReport> = [];
    for (const adapter of input.adapters) {
      const report = yield* qualify({
        adapter,
        os: input.os,
        ...(input.persistToPolicy !== undefined ? { persistToPolicy: input.persistToPolicy } : {}),
        ...(input.enabledForDeployment !== undefined
          ? { enabledForDeployment: input.enabledForDeployment }
          : {}),
      });
      reports.push(report);
    }
    return reports;
  });

  return QualificationRunner.of({
    qualify,
    qualifyAll,
  });
});

/** Live `QualificationRunner` Effect Layer (optionally persists into `HarnessCapabilityPolicyPort`). */
export const layer: Layer.Layer<QualificationRunner> = Layer.effect(QualificationRunner, make);
